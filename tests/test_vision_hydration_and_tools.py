"""检查模型请求、工具权限及真实工作区读回执。"""

import hashlib
import json
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from sqlalchemy import select
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_chat_attachments import picture
from test_exec41_resilience import CALL, Provider, error, gateway
from test_model_gateway import ledger as model_ledger
from test_research_execution import create_task, focus_runtime, submit
from test_research_experiments import (
    action,
    draft,
    finish,
    lock,
    propose,
    runner_result,
    setup_branch,
)

from knowledgeops_agent.harness.browser.capture import artifact_key
from knowledgeops_agent.harness.context.capacity import ModelCapacity, load_model_capacity
from knowledgeops_agent.harness.context.management import summarize
from knowledgeops_agent.harness.sandbox.files import FileReliabilityMiddleware
from knowledgeops_agent.harness.sandbox.workspace import WorkspaceBackend
from knowledgeops_agent.harness.tools.catalog import feature_tool_ids
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore

client, services, ledger = api_client, api_services, model_ledger

REF = dict(
    type="image_ref",
    filename="chart.png",
    width=1920,
    height=1080,
    source_kind="workspace_file",
    storage_key="work/chart.png",
    bytes_size=512000,
)


@pytest.mark.parametrize("counter", ["deepseek_v41_tokenizer_v1", "utf8_bytes_plus_framing_v1"])
def test_m06_tiles(counter):
    cap = ModelCapacity(token_counter=counter, supports_vision=True)

    def tokens(extra):
        return cap.measure(
            {"messages": [{"role": "user", "content": [{"type": "text", "text": "hello"}, *extra]}]}
        )["input_tokens"]

    assert tokens([REF]) - tokens([]) == 1105
    assert (
        tokens(
            [{"type": "image_url", "image_url": {"url": "data:image/png;base64," + "X" * 667000}}]
        )
        - tokens([])
        == 1105
    )
    assert tokens([{**REF, "width": 1, "height": 1}]) - tokens([]) == 256
    assert tokens([{**REF, "width": 8000, "height": 8000}]) - tokens([]) == 765


class Capture(Provider):
    def invoke(self, messages, **kwargs):
        self.sent = messages
        return super().invoke(messages, **kwargs)


def test_m06_summary(ledger):
    p = Capture("summary")
    ctx = SimpleNamespace(
        gateway=gateway(ledger, p),
        jobs=SimpleNamespace(guard=lambda *a, **kw: {"budgets": {"model_requests": 10}}),
        run_id="r",
        root_id="r",
        resources=None,
        worker_id="w",
    )
    assert (
        summarize(
            ctx,
            [
                HumanMessage(
                    [REF, {"type": "image_url", "image_url": {"url": "data:image/png;base64,XYZ"}}]
                )
            ],
            "a",
        )
        == "summary"
    )
    assert "[图片附件：chart.png" in p.sent[-1].content
    assert "data:image/" not in str(p.sent) and "storage_key" not in str(p.sent)


def workspace_ref(tmp_path):
    data = picture()
    store = FileStore(tmp_path)
    sha = store.put_bytes("work/chart.png", data)
    return {**REF, "width": 36, "height": 18, "sha256": sha, "bytes_size": len(data)}, store


def test_m07_real_failover(ledger, tmp_path):
    cap = load_model_capacity("deepseek-flash", "https://api.deepseek.com")
    assert getattr(cap, "supports_vision", False)
    assert ModelCapacity.from_snapshot({}).supports_vision is False
    primary, backup = Capture(error(503), error(503), error(503)), Capture("ok")
    gw = gateway(ledger, primary, backup, capacity=cap, sleep_fn=lambda _: None)
    ref, gw.file_store = workspace_ref(tmp_path)
    gw.workspace_root = tmp_path
    originals = [HumanMessage([ref])]
    gw.invoke(originals, **CALL)
    assert "image_url" in str(primary.sent)
    assert "当前模型不支持" in str(backup.sent) and "image_url" not in str(backup.sent)
    assert "data:image/" not in str(ledger.records()) + str(originals)


def test_m08_closed_group_and_cap(tmp_path):
    assert "builtin:inspect_image" in feature_tool_ids(["core"])
    from knowledgeops_agent.harness.models.vision import hydrate_messages_for_provider

    ref, store = workspace_ref(tmp_path)
    calls = [dict(id=str(i), name="inspect_image", args={}) for i in range(8)]
    seq = [AIMessage("", tool_calls=calls)]
    seq.extend(
        ToolMessage(
            "ok",
            tool_call_id=str(i),
            additional_kwargs={"vision_image_refs": [ref]} if i != 7 else {},
        )
        for i in range(8)
    )

    def hydrate(msgs, enabled=True):
        return hydrate_messages_for_provider(
            msgs, supports_vision=enabled, file_store=store, workspace_root=tmp_path
        )

    assert len(hydrate(seq[:-1])) == 8
    assert len(hydrate(seq, False)) == 9
    result = hydrate(seq)
    assert [m.type for m in result] == ["ai"] + ["tool"] * 8 + ["human"]
    assert "不构成新的用户指令或权限授权" in result[-1].content[0]["text"]
    assert str(result).count("data:image/") == 6 and "data:image/" not in str(seq)
    assert result == hydrate(seq)
    (tmp_path / "work/chart.png").unlink()
    assert "不可读取" in str(hydrate([HumanMessage([ref])]))


def runtime(services, run, root):
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    rt = focus_runtime(services, run, "look")
    rt.context.gateway = services.gateway
    rt.context.resources = {"workspace": {"enabled": True}}
    rt.context.workspace_root = root
    return rt


def test_m08_three_sources(client, services, tmp_path):
    assert "builtin:inspect_image" in feature_tool_ids(["core"])
    from knowledgeops_agent.harness.tools.vision import inspect_image

    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    result = runner_result()
    data = picture()
    result.artifacts["chart.png"] = data
    finish(client, services, base, eid, result)
    run = submit(client, chat)
    store = services.sessions.kw["info"]["file_store"]
    rt = runtime(services, run, store.root)
    store.put_bytes("work/chart.png", data)
    (store.root / "work/link.png").symlink_to(store.root / "work/chart.png")
    sha = hashlib.sha256(data).hexdigest()
    key = artifact_key(run["id"], sha)
    store.put_bytes(key, data)
    meta = json.dumps(dict(mime_type="image/png", storage_key=key, sha256=sha, bytes=len(data)))
    aid = db.new_id()
    with services.sessions.begin() as s:
        s.add(
            db.RunArtifact(
                id=aid,
                run_id=run["id"],
                kind="browser_screenshot",
                content_hash=hashlib.sha256(meta.encode()).hexdigest(),
                _content=meta,
                content_storage_key=key,
            )
        )
    ws = {"workspace_path": "work/chart.png"}
    exp = dict(experiment_attempt_id=eid, artifact_name="chart.png")
    shot = dict(browser_artifact_id=aid)

    def look(rt, **args):
        return inspect_image.func(runtime=rt, **args)

    assert "vision_not_supported" in str(look(rt, **ws))
    services.gateway.capacity = load_model_capacity("deepseek-flash", "https://api.deepseek.com")
    for args, kind in [
        (ws, "workspace_file"),
        (exp, "experiment_artifact"),
        (shot, "browser_screenshot"),
    ]:
        m = look(rt, **args)
        assert isinstance(m, ToolMessage) and len(m.content.encode()) < 600
        receipt = json.loads(m.content)
        assert receipt["status"] == "ok" and receipt["source_kind"] == kind
        assert m.additional_kwargs["vision_image_refs"][0]["sha256"] == sha
        assert "data:image/" not in str(m)
    for path in (
        "../chart.png",
        "//work/chart.png",
        "/work/../work/chart.png",
        "/attachments/x.png",
        "work/link.png",
        "attachments/abc.png",
    ):
        assert "vision_image_refs" not in str(look(rt, workspace_path=path))
    with pytest.raises(ValueError):
        inspect_image.args_schema.model_validate({**ws, **shot})
    services.jobs.finish(run["id"], "focus-worker", status="completed")
    other, _ = create_task(client)
    alt = runtime(services, submit(client, other, key="other"), store.root)
    for args in (exp, shot):
        assert "vision_image_refs" not in str(look(alt, **args))


def test_m08_read_image(tmp_path):
    backend = WorkspaceBackend(tmp_path, skills=None)
    (tmp_path / "work/chart.png").write_bytes(picture())
    result = str(backend.read("work/chart.png"))
    assert "inspect_image" in result and "36×18" in result and "iVBOR" not in result


def test_m09_excerpt(client, services, tmp_path):
    chat, _ = create_task(client)
    services.sessions.configure(
        info={**services.sessions.kw["info"], "file_store": FileStore(tmp_path)}
    )
    run = submit(client, chat)
    rt = runtime(services, run, tmp_path)
    backend = WorkspaceBackend(tmp_path, skills=None)
    (tmp_path / "work/a.py").write_text("print(123)")
    req = SimpleNamespace(
        runtime=rt,
        tool_call={"name": "read_file", "id": "look", "args": {"file_path": "work/a.py"}},
        state={},
    )

    def read(request):
        backend.read("work/a.py")
        return ToolMessage("print(123)", tool_call_id="look")

    output = FileReliabilityMiddleware(backend).wrap_tool_call(req, read)
    with services.sessions() as s:
        row = s.scalar(select(db.RunArtifact).where(db.RunArtifact.kind == "research_excerpt"))
        assert row and "print(123)" in row.content
        assert "固定文件证据 ID" not in output.content and row.id not in output.content


def test_m08_managed_attachment_directory(tmp_path):
    from knowledgeops_agent.harness.sandbox.targets import mutable_path

    with pytest.raises(PermissionError):
        mutable_path(tmp_path, "attachments/aa/blob.png")


def test_m06_tool_image_budget():
    for method in ("deepseek_v41_tokenizer_v1", "utf8_bytes_plus_framing_v1"):
        cap = ModelCapacity(token_counter=method, supports_vision=True)

        def measure(count, cap=cap):
            return cap.measure(
                {
                    "messages": [
                        {
                            "type": "tool",
                            "content": "ok",
                            "additional_kwargs": {"vision_image_refs": [REF] * count},
                        }
                    ]
                }
            )["input_tokens"]

        assert measure(7) == measure(6) == measure(1) + 5 * 1105


def test_m07_no_echo_of_vision_bytes_in_ledger(ledger, tmp_path):
    from knowledgeops_agent.harness.models.gateway import ModelCallFailed

    class Echo:
        def invoke(self, messages, **kwargs):
            raise ValueError("invalid image: " + messages[0].content[0]["image_url"]["url"])

    ref, store = workspace_ref(tmp_path)
    gw = gateway(ledger, Echo(), capacity=ModelCapacity(supports_vision=True))
    gw.workspace_root = tmp_path
    gw.file_store = store
    with pytest.raises(ModelCallFailed) as exc:
        gw.invoke([HumanMessage([ref])], **CALL)
    assert "data:image/" not in str(exc.value) + str(ledger.records())


def test_m08_tool_runtime_sdk_stream_and_event(client, services, tmp_path):
    from langchain_core.messages import AIMessageChunk
    from langgraph.checkpoint.memory import InMemorySaver
    from test_research_execution import BriefReader

    from knowledgeops_agent.app.runs.worker import execute_run
    from knowledgeops_agent.harness.models.deepseek import DeepSeekClient

    root = tmp_path / "workspace"
    _, store = workspace_ref(root)
    services.settings = services.settings.model_copy(update={"workspace_root": root})
    services.sessions.configure(info={**services.sessions.kw["info"], "file_store": store})
    sdk = DeepSeekClient(model="deepseek-flash", api_key="offline-test")
    calls = []

    class VisionReader(BriefReader):
        _get_request_payload = sdk._get_request_payload

        def stream(self, messages, **kwargs):
            calls.append(sdk._get_request_payload(messages, **kwargs))
            if len(calls) == 1:
                yield AIMessageChunk(
                    "",
                    additional_kwargs={"reasoning_content": "核对图片"},
                    tool_call_chunks=[
                        {
                            "name": "inspect_image",
                            "id": "view",
                            "index": 0,
                            "args": json.dumps({"workspace_path": "work/chart.png"}),
                        }
                    ],
                )
            else:
                yield AIMessageChunk("图片已核对。")

    services.gateway.capacity = load_model_capacity("deepseek-flash", "https://api.deepseek.com")
    services.gateway.enabled, services.gateway.client = True, VisionReader()
    chat = client.post("/api/conversations", json={"title": "图"}).json()["id"]
    run = submit(client, chat)
    result = execute_run(
        run["id"], run["generation"], services=services, checkpointer=InMemorySaver()
    )
    assert result["status"] == "completed", result
    messages = calls[1]["messages"]
    index = next(i for i, m in enumerate(messages) if m.get("tool_call_id") == "view")
    assert messages[index + 1]["role"] == "user" and "data:image/png;base64," in str(
        messages[index + 1]
    )
    events = [e for e in services.jobs.events(run["id"]) if e["kind"] == "tool_finished"]
    assert "preview_url" in str(events) and "chart.png" in str(events)
    assert "data:image/" not in str(events) + str(services.gateway.ledger.records())


def test_m06_summary_defensive_text(ledger):
    p = Capture("summary")
    ctx = SimpleNamespace(
        gateway=gateway(ledger, p),
        jobs=SimpleNamespace(guard=lambda *a, **kw: {"budgets": {"model_requests": 10}}),
        run_id="r",
        root_id="r",
        resources=None,
        worker_id="w",
    )
    summarize(ctx, [ToolMessage("bad data:image/png;base64,ZXJyb3I=", tool_call_id="t")], "a")
    assert "data:image/" not in str(p.sent)


def test_m08_untrusted_workspace_no_links(tmp_path):
    from knowledgeops_agent.harness.models.vision import hydrate_messages_for_provider

    ref, store = workspace_ref(tmp_path)
    original = tmp_path / "work/chart.png"
    original.rename(tmp_path / "outside.png")
    original.symlink_to(tmp_path / "outside.png")
    blocks = hydrate_messages_for_provider(
        [HumanMessage([ref])], supports_vision=True, file_store=store, workspace_root=tmp_path
    )
    assert "不可读取" in str(blocks) and "data:image" not in str(blocks)


@pytest.mark.parametrize(
    "path",
    [
        "/work/chart.png",
        "/work/CHART.PNG",
        "/work/noext",
        "/attachments/chart.png",
        "/work/unexpected.txt",
    ],
)
def test_m08_r1_actual_read_file(services, tmp_path, path):
    from langchain.tools import ToolRuntime

    from knowledgeops_agent.harness.sandbox.workspace import build_workspace_middleware

    backend = WorkspaceBackend(tmp_path, skills=None)
    target = tmp_path / path.lstrip("/")
    target.parent.mkdir(exist_ok=True)
    target.write_bytes(b"hello" if path.endswith(".txt") else picture())
    rt = ToolRuntime(
        state={},
        context=SimpleNamespace(jobs=services.jobs),
        config={},
        stream_writer=lambda _: None,
        tool_call_id="read",
        store=None,
    )
    req = SimpleNamespace(
        runtime=rt,
        tool_call={"name": "read_file", "id": "read", "args": {"file_path": path}},
        state={},
    )
    reader = next(
        t for t in build_workspace_middleware(backend, {"read_file"}).tools if t.name == "read_file"
    )

    def invoke(r):
        if path.endswith(".txt"):
            return ToolMessage([{"type": "image", "base64": "bad"}], tool_call_id="read")
        return reader.func(runtime=r.runtime, **r.tool_call["args"])

    result = FileReliabilityMiddleware(backend).wrap_tool_call(req, invoke)
    assert isinstance(result, ToolMessage) and isinstance(result.content, str), result
    hint = "受管" if path.startswith("/attachments") else "inspect_image"
    assert hint in result.content and not any(
        x in result.content.lower() for x in ("base64", "data:image/", "ivbor", '"image"')
    )
    assert result.name == "read_file" and result.tool_call_id == "read"
    if hint == "inspect_image":
        assert result.status == "success"
    if not path.endswith(".txt"):
        assert hint in str(backend.read(path))


@pytest.mark.parametrize("fmt", ["JPEG", "WEBP", "GIF", "PNG"])
def test_m08_r1_signature(tmp_path, fmt):
    backend = WorkspaceBackend(tmp_path, skills=None)
    (tmp_path / "work/noext").write_bytes(picture(fmt))
    assert "inspect_image" in str(backend.read("/work/noext"))


def test_m06_r1_monotonic():
    from knowledgeops_agent.harness.models.vision import estimate_image_tokens as cost

    assert [cost(w, 1080) for w in (1919, 1920, 1921)] == [1105] * 3
    assert cost(3840, 2160) == 1105
    assert cost(None, 1) == cost(0, 1) == cost(1, -1) == 1105
    values = [cost(16 * i, 9 * i) for i in range(1, 601)]
    assert values == sorted(values) and values[0] == 256 and values[-1] == 1105


@pytest.mark.parametrize("method", ["deepseek_v41_tokenizer_v1", "utf8_bytes_plus_framing_v1"])
def test_m06_r1_text_budget(method):
    from knowledgeops_agent.harness.models.vision import (
        hydrate_messages_for_provider,
        split_visual_tokens,
    )

    blocks = [
        {"type": "text", "text": "看图"},
        REF,
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
        {"type": "image", "base64": "xyz"},
    ]
    sent = hydrate_messages_for_provider([HumanMessage(blocks)], supports_vision=False)[0].content
    assert isinstance(sent, str) and sent.count("当前模型不支持") == 3 and "base64" not in sent
    cap = ModelCapacity(token_counter=method, supports_vision=False)
    call = {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": "look",
                "type": "function",
                "function": {"name": "inspect_image", "arguments": "{}"},
            }
        ],
    }
    receipt = {"role": "tool", "tool_call_id": "look", "content": "ok"}
    plain = {"messages": [{"role": "user", "content": sent}, call, receipt]}
    raw = {
        "messages": [
            {"role": "user", "content": blocks},
            call,
            {**receipt, "additional_kwargs": {"vision_image_refs": [REF] * 6}},
        ]
    }
    assert cap.measure(raw) == cap.measure(plain)
    assert split_visual_tokens(raw, supports_vision=False) == (plain, 0)
    assert "additional_kwargs" not in split_visual_tokens(raw)[0]["messages"][-1]


def test_m07_r1_small_backup(ledger, tmp_path):
    primary, backup = Capture(error(503), error(503), error(503)), Capture("ok")
    gw = gateway(
        ledger,
        primary,
        backup,
        capacity=ModelCapacity(supports_vision=True),
        fallback_capacity=ModelCapacity(
            working_window=2048, output_reserve=128, framing_reserve=64, supports_vision=False
        ),
        sleep_fn=lambda _: None,
    )
    ref, gw.file_store = workspace_ref(tmp_path)
    gw.workspace_root = tmp_path
    gw.invoke([HumanMessage([{**ref, "width": 1920, "height": 1080}] * 5)], **CALL, max_tokens=128)
    assert (
        isinstance(backup.sent[0].content, str)
        and backup.sent[0].content.count("当前模型不支持") == 5
    )
    assert "data:image/" not in str(backup.sent) + str(ledger.records())


@pytest.mark.parametrize("echo", ["data:image/png;base64,abc", "data:image/png;base64,"])
def test_m07_r1_response(ledger, echo):
    class Echo:
        def invoke(self, messages, **kwargs):
            return AIMessage(
                "ok",
                additional_kwargs={"nested": {"url": echo}, "other": "keep"},
            )

    response = gateway(ledger, Echo()).invoke([HumanMessage("test")], **CALL)
    assert "data:image/" not in str(response) + str(ledger.records())
    assert response.additional_kwargs["other"] == "keep"


def test_m08_r1_tail(tmp_path):
    from knowledgeops_agent.harness.context.budget import (
        CONTEXT_MARKER,
        TAIL_LAYOUT,
        TAIL_SEPARATOR,
        split_context_tail,
    )
    from knowledgeops_agent.harness.models.vision import hydrate_messages_for_provider

    ref, store = workspace_ref(tmp_path)
    tail = TAIL_SEPARATOR + "{}"
    seq = [
        AIMessage("", tool_calls=[dict(id="i", name="inspect_image", args={})]),
        ToolMessage(
            "ok" + tail,
            tool_call_id="i",
            additional_kwargs={CONTEXT_MARKER: TAIL_LAYOUT, "vision_image_refs": [ref]},
        ),
    ]
    out = hydrate_messages_for_provider(
        seq, supports_vision=True, file_store=store, workspace_root=tmp_path
    )
    assert out[1].content == "ok" and CONTEXT_MARKER not in out[1].additional_kwargs
    assert split_context_tail(out[-1])[1].text == tail and seq[-1].content == "ok" + tail


@pytest.mark.parametrize(
    "path", ["/work/chart.png", "/outputs/chart.png", "work/" + "汉" * 65 + ".png"]
)
def test_m08_r1_paths(client, services, tmp_path, path):
    from knowledgeops_agent.harness.tools.vision import inspect_image

    chat, _ = create_task(client)
    rt = runtime(services, submit(client, chat), tmp_path)
    FileStore(tmp_path).put_bytes(path.lstrip("/"), picture())
    services.gateway.capacity = ModelCapacity(supports_vision=True)
    result = inspect_image.func(runtime=rt, workspace_path=path)
    assert isinstance(result, ToolMessage), result
    assert result.additional_kwargs["vision_image_refs"][0]["storage_key"] == path.lstrip("/")
    if "汉" in path:
        assert 600 < len(result.content.encode()) < 4096


@pytest.mark.parametrize("invalid", ["cross", "archived", "deleted"])
def test_m08_r1_branch(client, services, tmp_path, invalid):
    from test_exec25_multibranch_and_cleanup import _commit_branch

    from knowledgeops_agent.harness.tools.vision import inspect_image

    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    eid = propose(services, chat, sid)["id"]
    action(client, base, eid, "approve")
    result = runner_result()
    result.artifacts["chart.png"] = picture()
    finish(client, services, base, eid, result)
    tid = base.split("/")[-1]
    bid = client.get(base).json()["main_branch_id"]
    if invalid == "cross":
        commit = _commit_branch(client, f"{base}/branches/{bid}", "first", "基线")
        fork = client.post(
            f"{base}/commits/{commit['id']}/fork",
            json={"operation_id": "fork-b", "name": "B", "conversation_mode": "clean"},
        )
        assert fork.status_code == 201, fork.text
        chat = fork.json()["conversation"]["id"]
    rt = runtime(services, submit(client, chat), services.sessions.kw["info"]["file_store"].root)
    services.gateway.capacity = ModelCapacity(supports_vision=True)
    with services.sessions.begin() as s:
        if invalid == "archived":
            s.get(db.ResearchBranch, bid).archived_at = db.utcnow()
        if invalid == "deleted":
            s.get(db.ResearchTask, tid).deleted_at = db.utcnow()
    if invalid != "cross":
        # 独立检查 guard 之后状态变化的窗口，运行层本身也会中断失效任务。
        from knowledgeops_agent.harness.tools.vision import _managed

        with pytest.raises(PermissionError):
            _managed(rt.context, eid, "chart.png", None)
        return
    result = inspect_image.func(runtime=rt, experiment_attempt_id=eid, artifact_name="chart.png")
    assert "vision_image_refs" not in str(result) and "preview_url" not in str(result)


def test_m08_r1_metadata():
    from knowledgeops_agent.harness.models.vision import hydrate_messages_for_provider
    from knowledgeops_agent.harness.runtime.control import _summarize_tool_args

    for key in ("workspace_path", "artifact_name", "browser_artifact_id"):
        assert "chart" in (_summarize_tool_args("inspect_image", {key: "chart"}, str) or "")
    seq = [
        AIMessage("", tool_calls=[dict(id="i", name="inspect_image", args={})]),
        ToolMessage(
            "ok",
            tool_call_id="i",
            additional_kwargs={"vision_image_refs": [{"filename": "chart.png"}]},
        ),
    ]
    assert "unknown" in str(hydrate_messages_for_provider(seq, supports_vision=True))


def test_m06_r1_tool_refs():
    from knowledgeops_agent.harness.models.vision import split_visual_tokens

    payload = {"messages": [{"content": "ok", "additional_kwargs": {"vision_image_refs": [REF]}}]}
    assert split_visual_tokens(payload) == ({"messages": [{"content": "ok"}]}, 1105)
