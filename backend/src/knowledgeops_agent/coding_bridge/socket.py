"""API 持有出站连接。所有阻塞 I/O 均在事件循环之外，事务中只决定状态和下一帧。"""

import asyncio
import hmac
import json
import logging
import re
import time
from collections import deque
from urllib.parse import urlsplit

from fastapi import WebSocket, WebSocketDisconnect
from sqlalchemy import select

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.external_mcp import tools as external_tools
from knowledgeops_agent.external_mcp.service import Identity
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.maintenance import MaintenanceLost
from knowledgeops_agent.research import experiment_assets
from knowledgeops_agent.research.git_code_source import SHA, CodingRepoStore

from . import clarification, contracts, relay, service, state
from .state import ACTIVE, B, D, finish, notify

MAX = 512 * 1024
log = logging.getLogger(__name__)


def authenticate(ws, svc):
    headers = ws.headers
    try:
        host = urlsplit("http://" + headers["host"])
        _ = host.port
        if (
            len(headers.getlist("host")) != 1
            or host.hostname not in svc.settings.api_allowed_hosts.split(",")
            or host.path
            or host.username is not None
            or host.query
            or host.fragment
            or "origin" in headers
            or ws.scope["query_string"]
            or not svc.settings.coding_bridge_enabled
            or not svc.maintenance
        ):
            return None
        svc.check_maintenance()
        scheme, token = headers["authorization"].split(" ", 1)
        if scheme != "Bearer" or not token or len(headers.getlist("authorization")) != 1:
            return None
        with svc.sessions() as s:
            b = state.current(s)
            if b and hmac.compare_digest(b.token_hash, relay.sha(token)):
                return b.id
    except Exception:
        return None


def control(kind, **payload):
    return dict(channel="control", type=kind, **payload)


def acp(did, **payload):
    return dict(channel="acp", delegation_id=did, payload=dict(jsonrpc="2.0", **payload))


def clean(value, n):
    if not isinstance(value, str) or "\0" in value or len(value) > n:
        raise ValueError()
    return value


def permission_text(value, limit):
    return "" if value is None else str(value).replace("\0", "")[:limit]


def permission_options(raw):
    """只接收可回传的选项，缺少 kind 时不推断为允许。"""
    options = []
    if not isinstance(raw, list):
        return options
    seen = set()
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        key = item.get("optionId") or item.get("id")
        if not isinstance(key, str):
            continue
        # 只展示前 16 项。其余仅核对原始 ID，防止拒绝时回传另一个允许项的 ID。
        if index >= 16:
            if key in seen:
                return []
            continue
        option_id = permission_text(key, 128)
        if not option_id.strip():
            continue
        if option_id in seen:
            return []
        seen.add(option_id)
        options.append(
            dict(
                optionId=option_id,
                name=permission_text(item.get("name"), 128) or option_id,
                kind=permission_text(item.get("kind"), 128),
            )
        )
    return options


class Connection:
    def __init__(self, svc, bid):
        self.svc = svc
        self.bid = bid
        self.cid = db.new_id()
        self.questions = {}
        self.calls = {}
        self.prompts = {}
        self.heads = {}
        self.last = time.monotonic()
        self.ttl = svc.settings.coding_bridge_heartbeat_ttl_seconds

    def register(self, f):
        if f.get("type") != "bridge.register" or f["channel"] != "control":
            raise ValueError()
        capabilities = f.get("capabilities")
        if not isinstance(capabilities, dict):
            raise ValueError()
        agents = capabilities.get("agents")
        if not isinstance(agents, dict) or any(not isinstance(v, dict) for v in agents.values()):
            raise ValueError()
        if not relay.lease(self.svc, self.cid, True):
            raise ValueError()
        with self.svc.sessions.begin() as s:
            lock_control(s)
            b = s.get(B, self.bid)
            if not b or b.status == "revoked":
                raise ValueError()
            state.offline(s, b)
            b.active_connection_id = self.cid
            b.status = "online"
            b.last_seen_at = b.updated_at = db.utcnow()
            b.host_name = clean(f.get("host_name", ""), 128)
            b.workspace_root_hint = clean(f.get("workspace_root_hint", ""), 512)
            b.capabilities = {
                **capabilities,
                "auto_approve": bool(capabilities.get("auto_approve", False)),
                "bridge_version": clean(f.get("bridge_version", ""), 64),
            }
        return control("bridge.ack", bridge_id=self.bid, server_time=db.utcnow().isoformat())

    def close(self):
        with self.svc.sessions.begin() as s:
            lock_control(s)
            b = s.get(B, self.bid)
            if b and b.active_connection_id == self.cid:
                state.offline(s, b)
        relay.forget(self.svc, self.cid)

    def check(self, s, did=None):
        b = s.get(B, self.bid)
        if not b or b.active_connection_id != self.cid or b.status != "online":
            raise ValueError()
        if did is None:
            return b
        d = s.get(D, did)
        if not d or d.bridge_id != b.id or d.status not in ACTIVE:
            return None
        return d

    def check_time(self):
        self.svc.check_maintenance()
        if (
            not self.svc.settings.coding_bridge_enabled
            or time.monotonic() - self.last >= self.ttl
            or not relay.lease(self.svc, self.cid)
        ):
            return False
        with self.svc.sessions() as s:
            self.check(s)
            expired = [
                d.id
                for d in s.scalars(select(D).where(D.bridge_id == self.bid, D.status.in_(ACTIVE)))
                if state.expired(d)
            ]
            overdue = (
                [
                    q.id
                    for q in s.scalars(
                        select(state.Q).where(
                            state.Q.id.in_(self.questions), state.Q.status == "pending_auto"
                        )
                    )
                    if (db.utcnow() - q.created_at).total_seconds() >= 45
                ]
                if self.questions
                else []
            )
        if expired:
            with self.svc.sessions.begin() as s:
                lock_control(s)
                for did in expired:
                    if d := self.check(s, did):
                        finish(s, d, "timed_out", "编码超时")
        for qid in overdue:
            clarification.settle(self.svc, qid)
        return True

    def replaced(self):
        with self.svc.sessions() as s:
            b = s.get(B, self.bid)
            return not b or b.status == "revoked" or b.active_connection_id not in (None, self.cid)

    def queue_prompts(self, s, did):
        # 控制通知和回合响应任意先到。连接独占有界 FIFO，收卷前再补读已提交标记。
        queue = self.prompts.setdefault(did, deque())
        if len(queue) < 16:
            queue.extend(state.take_steers(s, did, 16 - len(queue)))
        if not queue:
            self.prompts.pop(did, None)
        return queue

    def rpc(self, d, method, **params):
        key = db.new_id()
        self.calls[d.id] = (key, method)
        return acp(d.id, id=key, method=method, params=params)

    def workspace(self, did, collect):
        with self.svc.sessions() as s:
            d = self.check(s, did)
            if not d or d.status != ("collecting" if collect else "preparing"):
                return
            series = s.get(db.ResearchExperimentSeries, d.series_id)
            root = s.info["file_store"].root
            script = (
                experiment_assets.script(s, series)
                if d.repo_role == "verifier" and not collect
                else None
            )
            parent = (
                s.get(db.ResearchExperiment, d.parent_experiment_id)
                if d.parent_experiment_id
                else None
            )
            parent_sha = parent.code_commit_sha if parent else None
        store = CodingRepoStore(root)
        store.ensure(d.series_id, d.repo_role, script)
        head = store.head(d.series_id, d.repo_role)
        token = relay.issue(self.svc, d, "write" if collect else "read", self.cid)
        with self.svc.sessions.begin() as s:
            lock_control(s)
            current = self.check(s, did)
            if not current or current.status != d.status:
                relay.invalidate(s, did)
                return
            series = s.get(db.ResearchExperimentSeries, d.series_id)
            if series.status != ("draft" if d.repo_role == "verifier" else "locked"):
                raise ValueError()
            if not collect:
                self.heads[did] = head
                current.base_commit_sha = parent_sha or head
                if not series.code_repo_initialized_at:
                    series.code_repo_initialized_at = db.utcnow()
        fields = dict(
            delegation_id=did,
            series_id=d.series_id,
            repo_role=d.repo_role,
            git_url=f"/api/coding-bridge/git/{d.series_id}/{d.repo_role}",
            git_token=token,
        )
        if collect:
            return control(
                "workspace.collect", **fields, commit_message_hint="Research candidate " + did
            )
        task = f"# 编码任务\n{d.goal}\n\n系列目标：{series.goal}\n指标：{json.dumps(series.metric_spec, ensure_ascii=False)}\n角色：{d.repo_role}。仅编辑当前目录，不得操作 Git、读取凭证或联网。需要澄清时使用 ask_research_workbench。"
        return control(
            "workspace.prepare",
            **fields,
            mcp_tools=external_tools.catalog(Identity("委派", delegation_id=did)),
            series_short_id=d.series_id[:8],
            base_commit_sha=parent_sha or head,
            task_markdown=task,
            agent_kind=d.agent_kind,
            agent_model=d.agent_model,
            timeout_seconds=d.timeout_seconds,
        )

    def mcp_read(self, f):
        did = f["delegation_id"]
        self.svc.check_maintenance()
        with self.svc.sessions() as s:
            d = self.check(s, did)
            if not d or state.expired(d) or not self.svc.settings.coding_bridge_enabled:
                raise ValueError()
            who = Identity("委派·" + d.agent_kind, delegation_id=did, connection_id=self.cid)
        args = f.get("arguments")
        value = external_tools.invoke(
            self.svc, who, f.get("tool_name"), {} if args is None else args, f["request_id"]
        )
        # 防止慢查询完成时委派已终止、连接已被新桥替换。
        with self.svc.sessions() as s:
            if not self.check(s, did):
                raise ValueError()
        return value

    def collected(self, did, f):
        sha = f.get("result_commit_sha")
        with self.svc.sessions() as s:
            d = self.check(s, did)
            if not d:
                return
            if d.status != "collecting":
                if f.get("ok") is False:
                    return self.fail(did, "ACP 进程异常退出。")
                return
            root = s.info["file_store"].root
        head = self.heads.pop(did, None)
        valid = isinstance(sha, str) and SHA.fullmatch(sha) is not None
        if f.get("error") == "no_changes" or (valid and sha in (d.base_commit_sha, head)):
            return self.fail(did, "外部工具未修改文件，无新提交。")
        failure = "代码推送失败或提交无效。"
        if f.get("ok") is not True or not valid:
            return self.fail(did, failure)
        store = CodingRepoStore(root)
        if store.head(d.series_id, d.repo_role) != sha:
            return self.fail(did, failure)
        try:
            files = store.scan(d.series_id, d.repo_role, sha, latest=True)
            error = None
        except ValueError as exc:
            files = []
            error = str(exc)[:400]
        with self.svc.sessions.begin() as s:
            lock_control(s)
            d = self.check(s, did)
            if not d or d.status != "collecting":
                return
            if state.expired(d):
                return finish(s, d, "timed_out", "收卷超时")
            d.result_commit_sha = sha
            d.result_summary = clean(f.get("result_summary") or "", 1000)
            d.result_files_manifest = [
                {k: v for k, v in item.items() if k != "content"} for item in files
            ]
            d.preflight_status = "rejected" if error else "passed"
            d.preflight_error = error
            finish(s, d, "completed", error)
        if not error and d.origin == "auto_loop":
            try:
                service.action(
                    self.svc,
                    d.task_id,
                    did,
                    contracts.CodingDelegationActionRequest(
                        action="submit_experiment", operation_id=did
                    ),
                    automatic=True,
                )
            except Exception:
                with self.svc.sessions.begin() as s:
                    lock_control(s)
                    state.stop_loop(s, s.get(D, did), "自动送评失败，需人工确认。")

    def fail(self, did, reason):
        with self.svc.sessions.begin() as s:
            lock_control(s)
            if d := self.check(s, did):
                finish(s, d, "failed", reason)

    def incoming(self, f):
        if f["channel"] == "control" and f["type"] == "bridge.heartbeat":
            if (
                time.monotonic() - self.last >= self.ttl
                or not relay.lease(self.svc, self.cid)
                or not relay.lease(self.svc, self.cid, True)
            ):
                raise ValueError()
            with self.svc.sessions.begin() as s:
                lock_control(s)
                self.check(s).last_seen_at = db.utcnow()
            self.last = time.monotonic()
            return
        did = clean(f["delegation_id"], 36)
        if f["channel"] == "control" and f["type"] == "workspace.collected":
            return self.collected(did, f)
        if f["channel"] == "acp" and f["payload"].get("method") == "session/update":
            if did in self.calls:
                relay.cache(self.svc).set(relay.PREFIX + "progress:" + did, "running", ex=300)
            return
        with self.svc.sessions.begin() as s:
            lock_control(s)
            d = self.check(s, did)
            if not d:
                return
            if state.expired(d):
                return finish(s, d, "timed_out", "编码超时")
            if f["channel"] == "control":
                if f["type"] == "workspace.prepared" and d.status == "preparing":
                    if (
                        not f.get("ok")
                        or f.get("head_commit_sha", d.base_commit_sha) != d.base_commit_sha
                    ):
                        return finish(s, d, "failed", "同步目录或启动工具失败。")
                    relay.invalidate(s, did)
                    d.workspace_path_hint = clean(f.get("workspace_path_hint", ""), 512)
                    d.status = "running"
                    notify(s, d)
                    return self.rpc(
                        d,
                        "initialize",
                        protocolVersion=1,
                        clientCapabilities={},
                        clientInfo=dict(name="rw-bridge", version="1"),
                    )
                if f["type"] == "clarification.request":
                    qid = clarification.request(s, d, f["question"], f.get("context_hint", ""))
                    self.questions[qid] = (did, clean(f["request_id"], 128))
                    return
                if f.get("ok") is False:
                    return finish(s, d, "failed", "ACP 进程异常退出。")
                raise ValueError()
            if f["channel"] != "acp":
                raise ValueError()
            p = f["payload"]
            if p.get("jsonrpc") != "2.0":
                raise ValueError()
            if "method" in p:
                if "id" not in p:
                    return
                if p["method"] not in ("session/request_permission", "session/requestPermission"):
                    return acp(
                        did, id=p.get("id"), error={"code": -32601, "message": "unsupported"}
                    )
                params = p.get("params")
                if (
                    not isinstance(params, dict)
                    or d.status != "running"
                    or not d.acp_session_id
                    or params.get("sessionId") != d.acp_session_id
                    or any(k == did for k, _ in self.questions.values())
                    or not (options := permission_options(params.get("options")))
                ):
                    return acp(did, id=p["id"], result={"outcome": {"outcome": "cancelled"}})
                tool = params.get("toolCall")
                d.pending_permission = dict(
                    id=p["id"],
                    options=options,
                    title=permission_text(tool.get("title"), 512) if isinstance(tool, dict) else "",
                )
                d.status = "awaiting_permission"
                state.stop_loop(s, d, "外部编码请求权限确认。")
                notify(s, d)
                return
            key, method = self.calls.get(did, (None, None))
            if not method or p.get("id") != key:
                return
            if "error" in p or d.status != "running":
                return finish(s, d, "failed", "ACP 执行失败。")
            result = p["result"]
            if method == "initialize":
                if result.get("protocolVersion") != 1:
                    raise ValueError()
                return self.rpc(d, "session/new", cwd="", mcpServers=[])
            if method == "session/new":
                d.acp_session_id = clean(result["sessionId"], 128)
                if d.agent_model:
                    for option in result.get("configOptions") or []:
                        if (
                            isinstance(option, dict)
                            and option.get("type") == "select"
                            and (option.get("category") == "model" or option.get("id") == "model")
                            and isinstance(option.get("id"), str)
                        ):
                            return self.rpc(
                                d,
                                "session/set_config_option",
                                sessionId=d.acp_session_id,
                                configId=option["id"],
                                value=d.agent_model,
                            )
                    return self.rpc(
                        d, "session/set_model", sessionId=d.acp_session_id, modelId=d.agent_model
                    )
            if method in ("session/new", "session/set_model", "session/set_config_option"):
                return self.rpc(
                    d,
                    "session/prompt",
                    sessionId=d.acp_session_id,
                    prompt=[
                        dict(
                            type="text",
                            text="请阅读 .research-context/TASK.md 并完成任务。\n" + d.goal,
                        )
                    ],
                )
            reason = result.get("stopReason")
            if reason not in ("end_turn", "cancelled") or any(
                k == did for k, _ in self.questions.values()
            ):
                return finish(s, d, "failed", "编码未正常结束。")
            if queue := self.queue_prompts(s, did):
                text = queue.popleft()
                return self.rpc(
                    d,
                    "session/prompt",
                    sessionId=d.acp_session_id,
                    prompt=[{"type": "text", "text": text}],
                )
            if reason == "cancelled":
                return finish(s, d, "cancelled", "编码回合已取消。")
            d.status = "collecting"
            notify(s, d)
            self.calls.pop(did, None)
        try:
            return self.workspace(did, True)
        except Exception:
            return self.fail(did, "准备收卷失败。")

    def outgoing(self):
        f = relay.next_frame(self.svc, self.cid)
        if not f:
            return
        kind = f.get("type")
        did = f["delegation_id"]
        if kind == "workspace.prepare":
            try:
                return self.workspace(did, False)
            except Exception:
                return self.fail(did, "初始化仓库失败。")
        if kind == "delegation.steer":
            if did in self.calls:
                with self.svc.sessions.begin() as s:
                    lock_control(s)
                    if self.check(s, did):
                        self.queue_prompts(s, did)
            return
        if kind == "clarification.response":
            key = f["request_id"]
            if key in self.questions and self.questions[key][0] != did:
                return
            entry = self.questions.pop(key, None)
            if not entry:
                return
            _, f["request_id"] = entry
        if kind == "delegation.cancel":
            self.prompts.pop(did, None)
            self.calls.pop(did, None)
            self.heads.pop(did, None)
            self.questions = {k: v for k, v in self.questions.items() if v[0] != did}
        return f


async def read(ws):
    raw = await ws.receive_text()
    if len(raw.encode()) > MAX:
        raise ValueError()
    return json.loads(raw)


async def send(ws, frame):
    if frame:
        data = json.dumps(frame, ensure_ascii=False, allow_nan=False)
        if len(data.encode()) > MAX:
            raise ValueError()
        await asyncio.wait_for(ws.send_text(data), 5)


def mcp_result(did, rid, value=None):
    frame = control("mcp.result", delegation_id=did, request_id=rid)
    if value:
        frame.update(ok=not value["is_error"], **value)
        if len(json.dumps(frame, ensure_ascii=False).encode()) <= 65536:
            return frame
    frame.update(ok=False, is_error=True, text='{"error_code":"unavailable","message":"委派不可用、超时或请求过大，请缩小查询。"}')
    return frame


async def serve(ws: WebSocket):
    svc = ws.app.state.services
    io = asyncio.to_thread
    limiter = ws.app.state.limiter
    ip = limiter.client(ws)[0]
    if svc.settings.rate_limit_enabled and await io(limiter.blocked, "login", ip):
        await ws.close(code=4401)
        return
    bid = await io(authenticate, ws, svc)
    if not bid:
        if svc.settings.rate_limit_enabled:
            await io(limiter.check, "login", ip)
        await ws.close(code=4401)
        return
    conn = Connection(svc, bid)
    # 由单一 WS 主循环发送，线程超时仍占用名额，防止重试堆积。
    pending = {}
    await ws.accept()
    try:
        await send(ws, await io(conn.register, await asyncio.wait_for(read(ws), 10)))
        checked = keep = time.monotonic()
        while True:
            now = time.monotonic()
            if now - checked >= min(0.5, conn.ttl / 2):
                try:
                    live = await io(conn.check_time)
                except (ValueError, MaintenanceLost):
                    live = False
                if not live:
                    await send(
                        ws,
                        control(
                            "bridge.kick",
                            bridge_id=bid,
                            server_time=db.utcnow().isoformat(),
                            reason="连接已失效" if await io(conn.replaced) else "服务暂不可用",
                        ),
                    )
                    await ws.close(code=4401)
                    return
                checked = now
            if now - keep >= 15:
                for did, rid in list(conn.questions.values()):
                    await send(
                        ws, control("clarification.keepalive", delegation_id=did, request_id=rid)
                    )
                keep = now
            for key, (job, deadline) in list(pending.items()):
                if job.done():
                    del pending[key]
                    value = None if job.cancelled() or job.exception() else job.result()
                    if deadline:
                        await send(ws, mcp_result(*key, value if now <= deadline else None))
                elif deadline and now >= deadline:
                    pending[key] = (job, None)
                    await send(ws, mcp_result(*key))
            await send(ws, await io(conn.outgoing))
            try:
                f = await asyncio.wait_for(read(ws), 0.08)
            except TimeoutError:
                continue
            if f.get("channel") == "control" and f.get("type") == "mcp.call":
                did, rid = f.get("delegation_id"), f.get("request_id")
                if not all(isinstance(k, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", k) for k in (did, rid)):
                    continue
                if (did, rid) in pending:
                    continue
                if (len(json.dumps(f, ensure_ascii=False).encode()) > 65536 or len(pending) >= 6
                        or sum(k[0] == did for k in pending) >= 2):
                    await send(ws, mcp_result(did, rid))
                else:
                    job = asyncio.create_task(io(conn.mcp_read, f))
                    pending[did, rid] = (job, time.monotonic() + 15)
                continue
            await send(ws, await io(conn.incoming, f))
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        log.warning("编码连接已中断 %s", type(exc).__name__)
        await ws.close(code=1008)
    finally:
        import anyio

        with anyio.CancelScope(shield=True):
            for job, _ in pending.values():
                job.cancel()
            await asyncio.gather(*(job for job, _ in pending.values()), return_exceptions=True)
            await io(conn.close)
