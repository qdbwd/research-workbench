"""离线 WebSocket 连接器，审批时校验研究前提，收卷复用同一终态钩子。"""

import pytest
from sqlalchemy import select
from test_api_worker import client as client
from test_api_worker import services as services
from test_compute_assets import wire as wire
from test_exec53 import D, connect, pair, post
from test_exec53 import isolate as isolate
from test_exec58_engine import active, claim
from test_exec58_plan_and_autopilot import offline_plan_mode as offline_plan_mode
from test_exec58_plan_and_autopilot import ok
from test_research_experiments import draft, lock, setup_branch
from test_research_map import update_node

from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.coding_bridge import state
from knowledgeops_agent.coding_bridge.service import propose_coding_delegation
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research.service import _append


@pytest.mark.parametrize("drift", ["sibling", "goal", "constraints", "ancestor"])
def test_g12_g15_manual_approval(client, services, tmp_path, drift):
    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    with connect(client, pair(client)):
        r = claim(client, b, services)
        d = propose_coding_delegation(services.jobs, r, "w", "coding", sid, "verifier", "核验指标")
        assert d["status"] == "awaiting_approval"
        services.jobs.finish(r, "w")
        old = ok(client.get(b))
        if drift == "sibling":
            ok(update_node(client, old, "sibling", {"question": "核对独立数据"}))
        else:
            with services.sessions.begin() as s:
                lock_control(s)
                branch = s.get(db.ResearchBranch, old["main_branch_id"])
                head = s.get(db.ResearchRevision, branch.head_revision_id)
                change = {**head.state}
                if drift == "ancestor":
                    from knowledgeops_agent.research import maps

                    nodes = maps.load(s, head)
                    nodes[n]["criteria"] = "改变前提"
                    change["map_ref"] = maps._freeze_map(s, nodes)
                else:
                    change["brief"] = {**change["brief"], drift: "改变前提"}
                _append(s, branch, change, parent=head, reason="更改前提", origin="user")
        result = post(client, b + D + d["id"] + "/action", action="approve")
        if drift == "sibling":
            ok(result)
            assert not active(client, b)["pending_decisions"]
        else:
            assert result.status_code == 409 and result.json()["code"] == "revision_conflict"


@pytest.mark.parametrize(
    "role,terminal",
    [
        ("verifier", "completed"),
        ("candidate", "completed"),
        ("candidate", "awaiting_permission"),
        ("candidate", "interrupted"),
    ],
)
def test_g15_g17_g19_bridge_settle(client, services, tmp_path, role, terminal):
    from knowledgeops_agent.research import evaluator

    _, chat, b, n = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, n)["id"]
    if role == "candidate":
        lock(client, b, sid)
    with connect(client, pair(client)):
        r = claim(client, b, services, auto_external_coding=True, external_agent="codex")
        d = propose_coding_delegation(services.jobs, r, "w", "coding", sid, role, "核验指标")
        assert (
            d["status"] == "preparing" and d["origin"] == "autopilot" and d["agent_kind"] == "codex"
        )
        services.jobs.finish(r, "w")
        assert active(client, b)["status"] == "waiting_async"
        with services.sessions.begin() as s:
            lock_control(s)
            row = s.get(db.CodingDelegation, d["id"])
            ap = s.scalar(select(db.ResearchAutopilotSession))
            with pytest.raises(ValueError, match="coding_delegation"):
                evaluator.hard_check(s, ap, s.get(db.ResearchRevision, row.source_revision_id), {})
            if terminal == "completed":
                row.preflight_status = "passed"
                state.finish(s, row, terminal, "已收卷")
            elif terminal == "awaiting_permission":
                row.status = terminal
                state.notify(s, row)
        if terminal == "interrupted":
            services.jobs.recover_on_startup()
        a = active(client, b)
        if terminal == "awaiting_permission":
            # 挂起不是终态：保留该委派，然后验证真实终态确实收回引用。
            assert a["status"] == "blocked_user" and a["pending_decisions"]
            assert [item["id"] for item in a["waiting_async_refs"]] == [d["id"]]
            with services.sessions.begin() as s:
                lock_control(s)
                state.finish(s, s.get(db.CodingDelegation, d["id"]), "cancelled", "用户拒绝权限")
            a = active(client, b)
        assert not a["waiting_async_refs"]
        if terminal == "interrupted":
            assert a["status"] == "interrupted" and a["pending_decisions"]
        elif role == "verifier":
            assert (
                a["status"] == "blocked_user"
                and a["pending_decisions"][0]["category"] == "lock_verifier"
            )
            lock(client, b, sid)
            assert not active(client, b)["pending_decisions"]
        elif terminal == "completed":
            assert a["status"] == "running" and a["segment_index"] == 2
        else:
            assert a["status"] == "blocked_user" and a["pending_decisions"]


def test_g11_download_approval(client, services, tmp_path, wire):
    from test_compute_assets import D as downloads
    from test_compute_assets import request

    _, chat, b, n = setup_branch(client, services, tmp_path)
    r = claim(client, b, services)
    job = services.downloads.create(
        request(), agent=True, conversation_id=chat, research_task_id=ok(client.get(b))["id"]
    )
    assert job["status"] == "awaiting_approval"
    a = active(client, b)
    assert a["status"] == "running" and a["pending_decisions"][0]["ref_id"] == job["id"]
    ok(client.post(downloads + "/" + job["id"] + "/reject", json={"reason": "暂缓"}))
    assert not active(client, b)["pending_decisions"]
    services.jobs.finish(r, "w")
