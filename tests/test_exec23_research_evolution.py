"""研发专属会话、固定文档和 Markdown 导出的离线合同。"""

from io import BytesIO
from uuid import uuid4
from zipfile import ZipFile

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import event, select, text
from sqlalchemy.exc import IntegrityError
from test_api_worker import client as api_client
from test_api_worker import services as api_services
from test_research_execution import BriefReader, focus_runtime, submit
from test_research_map import update_node

client = api_client
services = api_services


def test_0069_nonempty_round_trip_and_single_active(_test_database_admin):
    _, engine = _test_database_admin
    assert engine.url.database == "knowledgeops_test"
    schema = "exec23_" + uuid4().hex
    with engine.begin() as conn:
        conn.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
        conn.exec_driver_sql(f'SET LOCAL search_path TO "{schema}"')
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0068")
        conn.exec_driver_sql("INSERT INTO conversations (id, title, created_at) VALUES ('c1','旧会话',now()), ('c2','另一个',now())")
        conn.exec_driver_sql(
            "INSERT INTO research_tasks (id,title,home_conversation_id,main_branch_id,status,control_version,created_at,deleted_at)"
            " VALUES ('t','任务','c1','b','open',1,now(),NULL), ('t-del','已删任务','c2','b-del','closed',1,now(),now())"
        )
        conn.exec_driver_sql(
            "INSERT INTO research_branches (id,task_id,name,head_revision_id)"
            " VALUES ('b','t','main','r'), ('b-del','t-del','main','r-del')"
        )
        conn.exec_driver_sql(
            "INSERT INTO research_revisions (id,branch_id,number,schema_version,state,content_hash,actor,origin,reason,created_at)"
            " VALUES ('r','b',1,1,'{}','hash','user','activation','旧修订',now()),"
            " ('r-del','b-del',1,1,'{}','hash2','user','activation','已删修订',now())"
        )
        for cycle in range(2):
            command.upgrade(cfg, "0069")
            assert conn.execute(text(
                "SELECT research_task_id,branch_id,conversation_id,status FROM research_branch_conversations"
            )).one() == ("t", "b", "c1", "active")
            with pytest.raises(IntegrityError), conn.begin_nested():
                conn.exec_driver_sql(
                    "INSERT INTO research_branch_conversations (id,research_task_id,branch_id,conversation_id,created_at)"
                    " VALUES ('other','t','b','c2',now())"
                )
            if cycle == 0:
                command.downgrade(cfg, "0068")
                assert conn.scalar(text("SELECT to_regclass('research_branch_conversations')")) is None
                assert conn.scalar(text("SELECT home_conversation_id FROM research_tasks WHERE id='t'")) == "c1"
        conn.exec_driver_sql("SET CONSTRAINTS ALL IMMEDIATE")
        conn.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')


def _start(client, *, chat=None, materials=()):
    chat = chat or client.post("/api/conversations", json={"title": "初始会话"}).json()
    task = client.post(f"/api/conversations/{chat['id']}/research-task", json={
        "operation_id": "start", "goal": "对照两条路线", "auto_run": False,
        "source_ids": list(materials),
    }).json()
    return chat, task, f"/api/research-tasks/{task['id']}"


def _save(client, branch, message):
    preview = client.get(branch + "/commit-preview").json()
    saved = client.post(branch + "/commits", json={
        "operation_id": message, "message": message, "preview_hash": preview["preview_hash"],
    })
    assert saved.status_code == 201, saved.text
    return saved.json()


def _current(client, base):
    result = client.get(base)
    assert result.status_code == 200, result.text
    return result.json()


def _revision_request(task, operation_id):
    return {"operation_id": operation_id, "expected_control_version": task["control_version"],
            "expected_revision_id": task["head"]["id"]}


def test_docs_and_branch_export(client):
    _, task, base = _start(client)
    state = task["head"]["state"]
    assert "标准交接规范" in state["research_rules_md"]
    assert "对照两条路线" in state["handoff_md"]
    body = {"operation_id": "edit", "expected_control_version": task["control_version"],
            "expected_revision_id": task["head"]["id"], "handoff_md": "# 本轮交接\n先复核证据"}
    saved = client.post(base + "/docs", json=body)
    assert saved.status_code == 200, saved.text
    assert client.post(base + "/docs", json=body).json() == saved.json()
    assert saved.json()["head"]["state"]["research_rules_md"] == state["research_rules_md"]
    assert client.post(base + "/docs", json={**body, "operation_id": "stale"}).status_code == 409
    assert client.post(base + "/docs", json={**body, "handoff_md": "文" * 8001}).status_code == 422
    _, other, other_base = _start(client)
    assert other["head"]["state"]["handoff_md"] == state["handoff_md"]
    assert _current(client, other_base)["workbench"]["documents"]["handoff_md"] == state["handoff_md"]
    branch = base + "/branches/" + task["main_branch_id"]
    exported = client.get(branch + "/export")
    assert exported.status_code == 200, exported.text
    with ZipFile(BytesIO(exported.content)) as archive:
        assert set(archive.namelist()) == {
            "RESEARCH_RULES.md", "HANDOFF.md", "BRIEF.md", "MAP.md", "materials/INDEX.md",
            "deliveries/README.md", "experiments/README.md",
        }
        assert "先复核证据" in archive.read("HANDOFF.md").decode()


def test_new_conversation_history_write_guard_and_reactivation(client, services):
    from knowledgeops_agent.persistence.models import ResearchBranchConversation

    chat, task, base = _start(client)
    body = {"operation_id": "new", "expected_control_version": task["control_version"], "mode": "new"}
    bound = client.post(base + "/conversation/bind", json=body)
    assert bound.status_code == 200, bound.text
    assert client.post(base + "/conversation/bind", json=body).json() == bound.json()
    new = bound.json()["conversation"]
    old = f"/api/conversations/{chat['id']}"
    view = client.get(old + "/research-task").json()
    assert view["conversation_role"] == "history"
    assert view["active_conversation"] == new
    message = client.post(old + "/messages", json={"request_key": "write", "content": "历史会话尝试写入"})
    assert message.status_code == 409 and message.json()["code"] == "research_history_conversation_readonly"
    original_run = client.get(old + "/messages").json()[0]["run_id"]
    steer_body = {"request_key": "steer", "expected_generation": 1, "content": "历史会话尝试引导"}
    for route, extra in ((old + "/steer", {"run_id": original_run}), (f"/api/runs/{original_run}/steer", {})):
        rejected = client.post(route, json={**steer_body, **extra})
        assert rejected.status_code == 409 and rejected.json()["code"] == "research_history_conversation_readonly"
    activated = client.post(base + "/conversation/activate", json={
        "operation_id": "activate", "expected_control_version": bound.json()["task"]["control_version"],
        "branch_id": task["main_branch_id"], "conversation_id": chat["id"],
    })
    assert activated.status_code == 200, activated.text
    assert activated.json()["conversation"]["id"] == chat["id"]
    active = client.get(base + "/branches").json()["items"][0]
    assert active["active_conversation"]["id"] == chat["id"]
    assert [row["id"] for row in active["history_conversations"]] == [new["id"]]
    outsider = client.post("/api/conversations", json={"title": "普通会话"}).json()
    hard_bind = client.post(base + "/conversation/bind", json={
        "operation_id": "outsider", "expected_control_version": activated.json()["task"]["control_version"],
        "mode": "existing", "conversation_id": outsider["id"],
    })
    assert hard_bind.status_code == 409 and hard_bind.json()["code"] == "conversation_not_in_branch"
    for conversation in (new, chat):
        target = f"/api/conversations/{conversation['id']}"
        version = client.get(target + "/deletion-preview").json()["version"]
        result = client.request("DELETE", target, json={"expected_version": version})
        assert result.status_code == 202, result.text
    with services.sessions() as session:
        assert not list(session.scalars(select(ResearchBranchConversation).where(
            ResearchBranchConversation.research_task_id == task["id"],
        )))
    branch = client.get(base + "/branches").json()["items"][0]
    assert branch["head"] == task["head"] and branch["active_conversation"] is None and not branch["history_conversations"]
    assert _current(client, base)["home_conversation_id"] is None


def test_tool_docs_and_dead_ends_preserve_permit_and_legacy_map(client, services):
    from test_research_autonomy import authorize

    from knowledgeops_agent.research.maps import diff_maps
    from knowledgeops_agent.research.tools import (
        set_research_focus,
        update_research_docs,
        update_research_map,
    )

    _, task, base = _start(client)
    added = update_node(client, task, "http-node", {"question": "哪条路线更稳？"})
    assert added.status_code == 200
    before = added.json()["map"]["nodes"][0]
    assert before["criteria"] == ""
    task = added.json()["task"]
    granted = authorize(client, task).json()["permit"]
    run = services.jobs.get_run(granted["run_id"])
    assert services.jobs.claim("focus-worker", run_id=run["id"], generation=run["generation"])
    update_research_map.func("save", "记录排除依据", focus_runtime(services, run, "map-one"),
                             node_id=before["id"], ruled_out="样本偏差")
    update_research_map.func("save", "记录待查方向", focus_runtime(services, run, "map-two"), question="需要哪些原始样本？")
    focus = set_research_focus.func(phase="investigation", reason="登记踩坑", dead_ends="缓存污染基准",
                                   runtime=focus_runtime(services, run, "focus-one"))
    update = {"reason": "更新守则", "runtime": focus_runtime(services, run, "docs-one"),
              "research_rules_md": "# 新工作守则"}
    docs = update_research_docs.func(**update)
    assert update_research_docs.func(**update) == docs
    task = _current(client, base)
    assert task["head"]["state"]["brief"]["dead_ends"] == "缓存污染基准"
    assert task["head"]["state"]["research_rules_md"] == "# 新工作守则"
    assert task["head"]["state"]["handoff_md"].startswith("#")
    assert focus["revision_id"] != docs["revision_id"] == task["head"]["id"]
    permit = client.get(base + "/autonomy").json()
    assert (permit["status"], permit["scope_revision_id"]) == ("active", docs["revision_id"])
    latest_map = client.get(base + "/map").json()
    after = next(node for node in latest_map["nodes"] if node["id"] == before["id"])
    assert next(node for node in latest_map["nodes"] if node["id"] != before["id"])["criteria"] == ""
    assert after["ruled_out"] == "样本偏差"
    before.pop("ruled_out")
    assert diff_maps({"nodes": [before]}, {"nodes": [after]})["changes"] == [
        {"id": before["id"], "types": ["ruled_out"]},
    ]
    saved = client.post(base + "/docs", json={**_revision_request(task, "http-docs"), "handoff_md": "人工交接"})
    assert saved.status_code == 200, saved.text
    assert saved.json()["head"]["state"]["research_rules_md"] == "# 新工作守则"
    assert client.get(base + "/autonomy").json()["status"] == "active"
    closed = client.post(base + "/control", json={
        "operation_id": "close", "action": "cancel", "expected_control_version": task["control_version"],
    }).json()
    blocked = client.post(base + "/docs", json={**_revision_request(closed, "closed-docs"), "handoff_md": "拒绝"})
    assert blocked.status_code == 409


def test_background_outline_and_handoff_keep_research_prefix_stable(client, services):
    from langgraph.checkpoint.memory import InMemorySaver

    from knowledgeops_agent.app.conversations import fingerprint
    from knowledgeops_agent.app.runs.worker import execute_run
    from knowledgeops_agent.harness.context.budget import background_data
    from knowledgeops_agent.persistence.models import ResearchBranch, ResearchMap, ResearchRevision
    from knowledgeops_agent.research.methods import RESEARCH_DUTIES
    from knowledgeops_agent.research.service import _append

    chat, task, _ = _start(client)
    nodes = {}
    for index in range(50):
        identifier = f"node-{index:02}"
        nodes[identifier] = {"id": identifier, "question": f"问题 {index:02} " + "样" * 120,
                             "status": "open", "parent_id": None if not index else "node-00",
                             "conclusion": "确认" if index == 1 else "", "ruled_out": "反例" if index == 2 else ""}
    manifest = {"schema_version": 1, "nodes": nodes}
    identity = fingerprint(manifest)
    with services.sessions.begin() as session:
        session.add(ResearchMap(id=identity, content=manifest))
        branch = session.get(ResearchBranch, task["main_branch_id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        _append(session, branch, {**head.state, "map_ref": identity}, parent=head, reason="大地图", origin="map_edit")
    provider = BriefReader()
    services.gateway.enabled, services.gateway.client = True, provider
    for index in range(2):
        run = submit(client, chat["id"], key=f"outline-{index}")
        result = execute_run(run["id"], run["generation"], services=services, checkpointer=InMemorySaver())
        assert result["status"] == "completed", result["outcome"]
    early, late = provider.requests
    assert "RESEARCH_RULES.md" in RESEARCH_DUTIES and "HANDOFF.md" in RESEARCH_DUTIES and "交接" in RESEARCH_DUTIES
    assert early[0].text == late[0].text
    first, third = [next(data["research"] for msg in request if (data := background_data(msg)))
                    for request in (early, late)]
    assert first["handoff_md"] and "handoff_md" not in third
    assert first["research_rules_md"] == third["research_rules_md"]
    assert first["map_node_total"] == 50 and first["map_outline_truncated"] is True
    outline = first["map_outline"]
    assert len(outline) == 40 and outline[1]["parent_id"] == outline[0]["id"]
    assert len(outline[0]["question"]) == 80 and outline[1]["has_conclusion"] and outline[2]["has_ruled_out"]


def test_commit_adoption_clone_and_replace_write_independent_lineage(client, services):
    from knowledgeops_agent.app.conversations import fingerprint
    from knowledgeops_agent.persistence.models import (
        KnowledgeDocument,
        KnowledgeVersion,
        ResearchBranch,
        ResearchMap,
        ResearchRevision,
    )
    from knowledgeops_agent.research import maps
    from knowledgeops_agent.research.service import _append

    chat, task, base = _start(client)
    main = f"{base}/branches/{task['main_branch_id']}"
    run = submit(client, chat["id"])
    with services.sessions.begin() as session:
        session.add(KnowledgeDocument(id="exec23-evidence"))
        session.flush()
        session.add(KnowledgeVersion(id="exec23-version", document_id="exec23-evidence", root_id=run["id"],
                                     number=1, category="工程", title="样本", body="基线样本用于复核", action="create"))
    evidence = services.knowledge.read_document("exec23-evidence", version_id="exec23-version", root_id=run["id"])
    parent_change = update_node(client, _current(client, base), "parent", {"question": "比较候选排序差异"})
    parent = parent_change.json()["map"]["nodes"][0]
    first = update_node(client, parent_change.json()["task"], "original", {
        "question": "采样窗口如何选择？", "parent_id": parent["id"], "ruled_out": "旧记录",
    }).json()
    original = next(node for node in first["map"]["nodes"] if node["id"] != parent["id"])
    fixed = _save(client, main, "对照起点")
    target = client.post(base + "/branches", json={
        "operation_id": "fork-for-adoption", "name": "对照分支", "source_commit_id": fixed["id"],
    }).json()
    lineage = {"node_id": original["id"], "research_commit_id": fixed["id"], "research_revision_id": fixed["revision_id"]}
    with services.sessions.begin() as session:
        branch = session.get(ResearchBranch, target["id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        target_id = _append(session, branch, {**head.state, "node_adoptions": {original["id"]: lineage}},
                            parent=head, reason="已有来源", origin="map_adopt").id
    explored = update_node(client, first["task"], "exploration", {
        "id": original["id"], "question": original["question"], "parent_id": parent["id"],
        "ruled_out": "排除单一样本", "evidence_ids": [evidence["id"]],
    })
    assert explored.status_code == 200, explored.text
    exploration = _save(client, main, "探索记录")
    params = {"source_commit_id": exploration["id"], "node_id": original["id"], "target_branch_id": target["id"],
              "target_parent_id": None, "expected_revision_id": target_id,
              "expected_control_version": task["control_version"], "mode": "clone_as_new"}
    preview_url, apply_url = base + "/map/commit-adoption-preview", base + "/map/commit-adopt"
    preview = client.post(preview_url, json=params)
    assert preview.status_code == 200, preview.text
    proposal = preview.json()
    assert proposal["resolved_parent_id"] == parent["id"] and proposal["existing_target_node"]["id"] == original["id"]
    assert proposal["preview_hash"] == client.post(preview_url, json=params).json()["preview_hash"]
    action = {**params, "preview_hash": proposal["preview_hash"], "reason": "保留探索", "operation_id": "cloned"}
    stale = client.post(apply_url, json={**action, "parent_strategy": "explicit"})
    assert stale.status_code == 409 and stale.json()["code"] == "adoption_conflict"
    adopted = client.post(apply_url, json=action)
    assert adopted.status_code == 200, adopted.text
    assert client.post(apply_url, json=action).json() == adopted.json()
    applied = adopted.json()
    cloned_id = applied["adopted_node_id"]
    target_nodes = {node["id"]: node for node in applied["map"]["nodes"]}
    assert cloned_id != original["id"] and target_nodes[original["id"]]["ruled_out"] == "旧记录"
    cloned = target_nodes[cloned_id]
    assert cloned["conclusion"] == "" and cloned["ruled_out"] == "排除单一样本"
    assert (cloned["parent_id"], cloned["status"], cloned["evidence_ids"]) == (parent["id"], "needs_review", [evidence["id"]])
    links = applied["map"]["node_adoptions"]
    assert links[original["id"]] == lineage and links[cloned_id]["target_node_id"] == cloned_id
    assert links[cloned_id]["node_id"] == original["id"]
    target_id = applied["map"]["revision_id"]
    decided = update_node(client, explored.json()["task"], "decision", {
        "id": original["id"], "question": original["question"], "parent_id": parent["id"],
        "conclusion": "分段取样", "ruled_out": "排除固定窗口", "evidence_ids": [evidence["id"]],
    })
    assert decided.status_code == 200, decided.text
    source = _save(client, main, "固定结论")
    replace = {**params, "mode": "replace", "expected_revision_id": target_id, "source_commit_id": source["id"]}
    proposal = client.post(preview_url, json=replace).json()
    assert proposal["after"]["ruled_out"] == "排除固定窗口"
    replaced = client.post(apply_url, json={**replace, "operation_id": "replace", "reason": "同步结论",
                                          "preview_hash": proposal["preview_hash"]})
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["adopted_node_id"] == original["id"]
    with services.sessions.begin() as session:
        branch = session.get(ResearchBranch, target["id"])
        head = session.get(ResearchRevision, branch.head_revision_id)
        nodes = dict(maps.load(session, head))
        for index in range(80 - len(nodes)):
            identity = f"capacity-{index}"
            nodes[identity] = {**parent, "id": identity, "status": "open"}
        content = {"schema_version": 1, "nodes": nodes}
        map_id = fingerprint(content)
        session.add(ResearchMap(id=map_id, content=content))
        target_id = _append(session, branch, {**head.state, "map_ref": map_id}, parent=head,
                            reason="容量上限夹具", origin="map_edit").id
    full = client.post(preview_url, json={**params, "expected_revision_id": target_id})
    assert full.status_code == 409 and full.json()["code"] == "map_capacity"


def test_material_classification_and_read_only_export_degrade_safely(client, services):
    from fixtures.research_revisions import append_legacy_brief

    from knowledgeops_agent.persistence.models import (
        ResearchDelivery,
        ResearchExperiment,
        ResearchPermit,
        Source,
        SourceVersion,
        utcnow,
    )

    sources = [client.post("/api/sources/text", json={"title": title, "content": content}).json()
               for title, content in (("已删除资料", "源一"), ("缺失原件", "源二"))]
    _, task, base = _start(client, materials=[source["id"] for source in sources])
    material = sources[0]["version_id"]
    before = _current(client, base)["workbench"]["materials"]
    assert {(row["category"], row["available"], row["source_kind"]) for row in before} == {("raw", True, "text")}
    task = update_node(client, task, "explore", {"question": "核对固定资料", "ruled_out": "旧资料不可复现"}).json()["task"]
    task = append_legacy_brief(services, task, {"dead_ends": "应排除不完整输入"})
    if "head" not in task:
        task = _current(client, base)
    with services.sessions.begin() as session:
        session.add(ResearchPermit(id="exec23-material-permit", task_id=task["id"], branch_id=task["main_branch_id"],
                                   scope_revision_id=task["head"]["id"], status="active", budgets={}, usage={}))
    body = {**_revision_request(task, "categorize"), "source_version_id": material, "category": "reference", "note": "只作反例"}
    saved = client.post(base + "/materials", json=body)
    assert saved.status_code == 200, saved.text
    assert client.post(base + "/materials", json=body).json() == saved.json()
    assert client.get(base + "/autonomy").json()["status"] == "active"
    assert client.post(base + "/materials", json={**body, "operation_id": "old"}).status_code == 409
    assert client.post(base + "/materials", json={**_revision_request(saved.json(), "unknown"), "source_version_id": "unknown"}).status_code == 404
    task = saved.json()
    branch = f"{base}/branches/{task['main_branch_id']}"
    with services.sessions.begin() as session:
        session.get(Source, sources[0]["id"]).deleted_at = utcnow()
        version = session.get(SourceVersion, sources[1]["version_id"])
        session.info["source_store"].path(version.storage_key).unlink()
        for index in range(2):
            session.add(ResearchDelivery(id=f"delivery-{index}", branch_id=task["main_branch_id"],
                                         source_revision_id=task["head"]["id"], submit_run_id=f"run-{index}",
                                         status="accepted", drain_state="settled", content={
                                             "title": "../../evil/name", "diagnosis": "诊断", "recommendations": "复核样本",
                                         }))
        session.add(ResearchExperiment(id="exec23-exp", branch_id=task["main_branch_id"],
                                       source_revision_id=task["head"]["id"], source_control_version=task["control_version"],
                                       propose_run_id="exec23-exp-run", specification={"question": "../../evil/name", "script": "RAW SCRIPT"},
                                       status="completed"))
    after = _current(client, base)["workbench"]["materials"]
    first = next(row for row in after if row["source_version_id"] == material)
    assert (first["available"], first["category"], first["note"]) == (False, "reference", "只作反例")
    commit = _save(client, branch, "固定材料与结论")
    settings = []

    def record_isolation(_conn, cursor, sql, *_args):
        if sql.startswith("SET TRANSACTION"):
            with cursor.connection.cursor() as inspection:
                inspection.execute("SELECT current_setting('transaction_read_only'), current_setting('transaction_isolation')")
                settings.append(inspection.fetchone())

    event.listen(services.engine, "after_cursor_execute", record_isolation)
    try:
        live = client.get(branch + "/export")
        frozen = client.get(branch + "/export", params={"commit_id": commit["id"]})
        fork = client.post(base + "/branches", json={
            "operation_id": "export-fork", "name": "导出旧工作线", "source_commit_id": commit["id"], "conversation_mode": "clean",
        })
        assert fork.status_code == 201, fork.text
        archived = client.post(branch + "/archive", json={
            "expected_revision_id": commit["revision_id"], "operation_id": "archive",
        })
        assert archived.status_code == 200, archived.text
        historical = client.get(branch + "/export")
    finally:
        event.remove(services.engine, "after_cursor_execute", record_isolation)
    assert settings.count(("on", "repeatable read")) >= 3
    for response in (live, frozen, historical):
        assert response.status_code == 200 and response.headers["content-type"] == "application/zip"
        with ZipFile(BytesIO(response.content)) as archive:
            names = archive.namelist()
            assert len(names) == len(set(names)) == 8
            assert all(not name.startswith("/") and ".." not in name.split("/") for name in names)
            assert "应排除不完整输入" in archive.read("BRIEF.md").decode()
            assert "旧资料不可复现" in archive.read("MAP.md").decode()
            index = archive.read("materials/INDEX.md").decode()
            assert all(value in index for value in ("材料已删除", "原件文件缺失", "参考文档", "只作反例"))
            assert "RAW SCRIPT" not in archive.read(next(name for name in names if name.startswith("experiments/"))).decode()
    bad = client.get(branch + "/export", params={"commit_id": commit["id"], "revision_id": task["head"]["id"]})
    assert bad.status_code == 422
    current = _current(client, base)
    closed = client.post(base + "/control", json={
        "operation_id": "close", "expected_control_version": current["control_version"], "action": "cancel",
    }).json()
    rejected = client.post(base + "/materials", json={
        **_revision_request(closed, "after-close"), "source_version_id": material, "note": "拒绝更新",
    })
    assert rejected.status_code == 409


def test_switch_and_fork_transcript_keep_original_branch_conversations(client, services):
    from knowledgeops_agent.persistence.models import ContinuationSnapshot, Conversation, Run

    project = client.post("/api/conversation-projects", json={
        "name": "研发会话项目", "request_key": "create-research-project",
    }).json()
    chat = client.post("/api/conversations", json={"title": "原分支", "project_id": project["id"]}).json()
    chat, task, base = _start(client, chat=chat)
    main = f"{base}/branches/{task['main_branch_id']}"
    commit = _save(client, main, "会话起点")
    fixed = f"{base}/commits/{commit['id']}/fork"
    initial_messages = client.get(f"/api/conversations/{chat['id']}/messages").json()
    fork = client.post(fixed, json={"operation_id": "fork-transcript", "name": "继承记录", "conversation_mode": "fork_current"})
    assert fork.status_code == 201, fork.text
    fork = fork.json()
    copied = fork["conversation"]["id"]
    copied_messages = client.get(f"/api/conversations/{copied}/messages").json()
    assert [(item["role"], item["content"]) for item in copied_messages] == [
        (item["role"], item["content"]) for item in initial_messages
    ]
    assert copied_messages[0]["id"] != initial_messages[0]["id"]
    with services.sessions() as session:
        row = session.get(Conversation, copied)
        assert row.project_id == project["id"] and row.forked_from_conversation_id == chat["id"]
        assert session.get(ContinuationSnapshot, row.latest_snapshot_id).content["artifact_ids"] == []
        assert not session.get(Run, copied_messages[0]["run_id"]).input_data.get("research")
    command = {"operation_id": "keep-main", "branch_id": task["main_branch_id"], "expected_write_version": 2}
    selected = client.post(base + "/write-branch", json=command)
    assert selected.status_code == 200 and selected.json()["conversation"]["id"] == chat["id"]
    fresh = client.post(base + "/write-branch", json={**command, "operation_id": "clean", "branch_id": fork["id"],
                        "expected_write_version": 3, "conversation_mode": "new_clean"})
    assert fresh.status_code == 200, fresh.text
    fresh_id = fresh.json()["conversation"]["id"]
    with services.sessions() as session:
        assert session.get(Conversation, fresh_id).project_id == project["id"]
    prior = client.post(base + "/write-branch", json={**command, "operation_id": "history", "branch_id": fork["id"],
                        "expected_write_version": 4, "conversation_id": copied})
    assert prior.status_code == 200 and prior.json()["conversation"]["id"] == copied
    branches = {row["id"]: row for row in client.get(base + "/branches").json()["items"]}
    assert branches[task["main_branch_id"]]["active_conversation"]["id"] == chat["id"]
    assert branches[fork["id"]]["active_conversation"]["id"] == copied
    assert [row["id"] for row in branches[fork["id"]]["history_conversations"]] == [fresh_id]


def test_trial_research_branch_conversations_share_host_assets_and_protect_deletion(client, services):
    from knowledgeops_agent.persistence.models import (
        KnowledgeDocument,
        KnowledgeVersion,
        Source,
    )
    from knowledgeops_agent.research.trial import CASE

    # 先写入正式库知识与材料，核验试用分支会话仍与正式库严格隔离。
    formal_source = client.post("/api/sources/text", json={"title": "正式库材料", "content": "正式库绝密内容"}).json()
    with services.sessions.begin() as session:
        session.add(KnowledgeDocument(id="formal-doc-p1"))
        session.flush()
        session.add(KnowledgeVersion(
            id="formal-ver-p1", document_id="formal-doc-p1", root_id="formal-root",
            number=1, category="正式", title="正式库知识", body="正式库正文", action="create",
        ))
        session.get(KnowledgeDocument, "formal-doc-p1").current_version_id = "formal-ver-p1"

    host = client.post("/api/conversations", json={"title": "试用宿主", "trial_case": CASE}).json()
    host_sources = services.sources.list_sources(conversation_id=host["id"])
    assert host_sources and formal_source["id"] not in {row["id"] for row in host_sources}
    sample_source = services.sources.get_source(host_sources[0]["id"])
    sample_segment_id = sample_source["segments"][0]["id"]

    _, task, base = _start(client, chat=host)
    main = f"{base}/branches/{task['main_branch_id']}"
    host_run = submit(client, host["id"], key="host-run")
    host_docs = services.knowledge.list_documents(root_id=host_run["id"])
    assert host_docs and "formal-doc-p1" not in {row["id"] for row in host_docs}
    sample_doc_id = host_docs[0]["id"]
    services.jobs.cancel(host_run["id"])

    def assert_trial_isolated(conversation_id: str, label: str):
        run = submit(client, conversation_id, key=f"run-{label}")
        try:
            listed_sources = services.sources.list_sources(conversation_id=conversation_id)
            assert {row["id"] for row in listed_sources} == {row["id"] for row in host_sources}
            run_sources = services.sources.list_sources(root_id=run["id"])
            assert {row["id"] for row in run_sources} == {row["id"] for row in host_sources}
            assert services.sources.get_source(sample_source["id"], root_id=run["id"])["id"] == sample_source["id"]
            assert services.sources.read_segment(sample_segment_id, root_id=run["id"])["source_id"] == sample_source["id"]
            with pytest.raises(KeyError):
                services.sources.get_source(formal_source["id"], root_id=run["id"])
            listed_docs = services.knowledge.list_documents(root_id=run["id"])
            assert {row["id"] for row in listed_docs} == {row["id"] for row in host_docs}
            assert services.knowledge.read_document(sample_doc_id, root_id=run["id"])["document_id"] == sample_doc_id
            with pytest.raises(KeyError):
                services.knowledge.read_document("formal-doc-p1", root_id=run["id"])
        finally:
            services.jobs.cancel(run["id"])

    # 1) bind(mode="new") 新开干净会话
    bound = client.post(base + "/conversation/bind", json={
        "operation_id": "trial-bind-new", "expected_control_version": task["control_version"], "mode": "new",
    })
    assert bound.status_code == 200, bound.text
    c_bind = bound.json()["conversation"]["id"]
    assert_trial_isolated(c_bind, "bind-new")

    # 保存固定提交，依次测试 fork(clean) 与 fork(fork_current)
    commit = _save(client, main, "试用起点")
    fork_clean = client.post(f"{base}/commits/{commit['id']}/fork", json={
        "operation_id": "trial-fork-clean", "name": "试用干净分支", "conversation_mode": "clean",
    })
    assert fork_clean.status_code == 201, fork_clean.text
    c_clean = fork_clean.json()["conversation"]["id"]
    assert_trial_isolated(c_clean, "fork-clean")

    fork_copy = client.post(f"{base}/commits/{commit['id']}/fork", json={
        "operation_id": "trial-fork-copy", "name": "试用继承分支", "conversation_mode": "fork_current",
    })
    assert fork_copy.status_code == 201, fork_copy.text
    c_copy = fork_copy.json()["conversation"]["id"]
    assert_trial_isolated(c_copy, "fork-copy")

    # 4) restart 重开分支新会话
    restart_branch = client.post(f"{base}/commits/{commit['id']}/fork", json={
        "operation_id": "trial-fork-restart", "name": "试用重开分支", "conversation_mode": "none",
    })
    assert restart_branch.status_code == 201, restart_branch.text
    current = _current(client, base)
    closed = client.post(base + "/control", json={
        "operation_id": "trial-close", "expected_control_version": current["control_version"], "action": "cancel",
    }).json()
    restarted = client.post(f"{base}/branches/{restart_branch.json()['id']}/restart", json={
        "operation_id": "trial-restart", "expected_control_version": closed["control_version"],
    })
    assert restarted.status_code == 200, restarted.text
    c_restart = restarted.json()["home_conversation_id"]
    assert c_restart not in {host["id"], c_bind, c_clean, c_copy}
    assert_trial_isolated(c_restart, "restart")

    # 存在存活分支会话时，删除初始试用宿主 C1 必须被硬阻断（409）
    preview_blocked = client.get(f"/api/conversations/{host['id']}/deletion-preview").json()
    assert preview_blocked["eligible"] is False
    assert preview_blocked["has_hard_blockers"] is True
    assert any(item.startswith("trial_assets_shared_by_research_task:") for item in preview_blocked["blockers"])
    rejected = client.request("DELETE", f"/api/conversations/{host['id']}", json={"expected_version": preview_blocked["version"]})
    assert rejected.status_code == 409, rejected.text

    # 删除全部非宿主分支会话 C2 后，原试用资产仍完整保留，随后允许删除 C1 并彻底回收试用资产
    def drain_conversation_deletion(conversation_id: str):
        preview = client.get(f"/api/conversations/{conversation_id}/deletion-preview").json()
        assert preview["eligible"] is True, preview
        accepted = client.request("DELETE", f"/api/conversations/{conversation_id}", json={"expected_version": preview["version"]})
        assert accepted.status_code == 202, accepted.text
        job_id = accepted.json()["id"]
        for _ in range(240):
            row = services.lifecycle.jobs.get(job_id)
            if row["status"] in {"failed", "completed"}:
                break
            services.lifecycle.conversations.step(identity=job_id)
        final = services.lifecycle.jobs.get(job_id)
        assert final["status"] == "completed", final

    for child_id in (c_bind, c_clean, c_copy, c_restart):
        drain_conversation_deletion(child_id)

    with services.sessions() as session:
        assert list(session.scalars(select(Source.id).where(Source.trial_conversation_id == host["id"])))
        assert list(session.scalars(select(KnowledgeDocument.id).where(KnowledgeDocument.trial_conversation_id == host["id"])))

    drain_conversation_deletion(host["id"])
    with services.sessions() as session:
        assert not list(session.scalars(select(Source.id).where(Source.trial_conversation_id == host["id"])))
        assert not list(session.scalars(select(KnowledgeDocument.id).where(KnowledgeDocument.trial_conversation_id == host["id"])))
        assert session.get(Source, formal_source["id"]) is not None
        assert session.get(KnowledgeDocument, "formal-doc-p1") is not None


def test_readonly_research_conversation_blocks_resume_compaction_and_queued_edit(client, services):
    from knowledgeops_agent.harness.context.continuation import content_hash
    from knowledgeops_agent.persistence.models import (
        ChatMessage,
        ContinuationSnapshot,
        Conversation,
        Run,
        new_id,
    )

    chat = client.post("/api/conversations", json={"title": "旧普通会话"}).json()
    # 开启研发前遗留一条普通 cancelled Run，并预先写入账本根额度与满足压缩条件的快照
    old_run = submit(client, chat["id"], key="pre-research-run")
    reservation = services.gateway.ledger.reserve(old_run["id"], old_run["id"], "agent", {}, root_limit=10)
    services.gateway.ledger.finish(reservation, response={"text": "ok"})
    original_limit = services.gateway.ledger.summary(old_run["id"])["root_limit"]
    assert original_limit == 10
    services.jobs.cancel(old_run["id"])
    with services.sessions.begin() as session:
        messages = [{"type": "human", "data": {"id": f"m-{idx}", "content": f"消息 {idx}"}} for idx in range(6)]
        content = {"messages": messages, "summary": "", "artifact_ids": [], "task_notes": []}
        snap = ContinuationSnapshot(
            id=new_id(), conversation_id=chat["id"], run_id=old_run["id"], generation=1,
            covered_sequence=1, format_version=2, content=content, content_hash=content_hash(content),
        )
        session.add(snap)
        session.flush()
        session.get(Conversation, chat["id"]).latest_snapshot_id = snap.id

    _, task, base = _start(client, chat=chat)
    bound = client.post(base + "/conversation/bind", json={
        "operation_id": "make-history", "expected_control_version": task["control_version"], "mode": "new",
    })
    assert bound.status_code == 200, bound.text

    # 1) 历史研发会话恢复开启研发前的旧普通 cancelled Run：必须返回 409 且绝不提前改写账本上限
    resumed = client.post(f"/api/runs/{old_run['id']}/resume", json={"budgets": {"model_requests": 42}})
    assert resumed.status_code == 409 and resumed.json()["code"] == "research_history_conversation_readonly"
    assert services.gateway.ledger.summary(old_run["id"])["root_limit"] == original_limit
    assert services.jobs.get_run(old_run["id"])["status"] == "cancelled"

    # 2) 历史研发会话主动压缩上下文：必须返回 409 research_history_conversation_readonly
    services.gateway.enabled = True
    try:
        compacted = client.post(f"/api/conversations/{chat['id']}/context-compaction", json={"request_key": "compact-ro"})
        assert compacted.status_code == 409 and compacted.json()["code"] == "research_history_conversation_readonly"

        # 已归档普通会话也不允许主动压缩
        archived_chat = client.post("/api/conversations", json={"title": "归档会话"}).json()
        assert client.patch(f"/api/conversations/{archived_chat['id']}", json={"archived": True}).status_code == 200
        archived_compact = client.post(
            f"/api/conversations/{archived_chat['id']}/context-compaction",
            json={"request_key": "compact-archived"},
        )
        assert archived_compact.status_code == 409
    finally:
        services.gateway.enabled = False

    # 3) 历史研发会话中的 queued 消息不允许被编辑或撤回
    queued_id = new_id()
    with services.sessions.begin() as session:
        session.add(Run(
            id=queued_id, root_id=queued_id, checkpoint_id=queued_id, conversation_id=chat["id"],
            kind="agent", origin="human", status="queued", task="待执行消息",
            budgets={"model_requests": 8, "tool_calls": 4, "searches": 2, "active_seconds": 300},
        ))
        session.flush()
        session.add(ChatMessage(
            id=new_id(), conversation_id=chat["id"], run_id=queued_id, role="user",
            content="待执行消息", user_sequence=99,
        ))
    edited = client.patch(f"/api/runs/{queued_id}/queued-message", json={"content": "试图偷改"})
    assert edited.status_code == 409 and edited.json()["code"] == "research_history_conversation_readonly"
    withdrawn = client.delete(f"/api/runs/{queued_id}/queued-message")
    assert withdrawn.status_code == 409 and withdrawn.json()["code"] == "research_history_conversation_readonly"


def test_round2_p2_skill_review_steer_replay_and_knowledge_export(client, services):
    from knowledgeops_agent.evolution.skill_review import _deliveries
    from knowledgeops_agent.persistence.models import (
        Evidence,
        KnowledgeDocument,
        KnowledgeVersion,
        ResearchDelivery,
        Run,
        new_id,
        utcnow,
    )
    from knowledgeops_agent.research.export import _evidence_notes

    chat, task, base = _start(client)
    run = submit(client, chat["id"], key="p2-run")
    assert services.jobs.claim("p2-worker", run_id=run["id"], generation=run["generation"])
    steer_body = {"run_id": run["id"], "request_key": "p2-steer-key", "expected_generation": run["generation"], "content": "补充口径"}
    steered = client.post(f"/api/conversations/{chat['id']}/steer", json=steer_body)
    assert steered.status_code in (200, 202), steered.text

    # 结束运行并在旧会话下登记一条已验收研发成果，随后切换到新会话，核验 skill_review 仍能按提交会话/分支会话匹配成果。
    delivery_id = new_id()
    with services.sessions.begin() as session:
        target_run = session.get(Run, run["id"])
        target_run.status = "cancelled"
        target_run.finished_at = utcnow()
        session.add(ResearchDelivery(
            id=delivery_id, branch_id=task["main_branch_id"], source_revision_id=task["head"]["id"],
            submit_run_id=run["id"], status="accepted", drain_state="settled",
            content={"title": "历史成果", "diagnosis": "ok", "recommendations": "ok"},
        ))
    bound = client.post(base + "/conversation/bind", json={
        "operation_id": "p2-bind-new", "expected_control_version": task["control_version"], "mode": "new",
    })
    assert bound.status_code == 200, bound.text

    with services.sessions() as session:
        matched = [row.id for row in session.scalars(_deliveries(chat["id"]))]
        assert delivery_id in matched

    # /conversations/{id}/steer 在会话变为 history 后：相同 request_key 仍可幂等回放，不同 run_id 报 404，新请求报 409。
    replay = client.post(f"/api/conversations/{chat['id']}/steer", json=steer_body)
    assert replay.status_code == steered.status_code and replay.json() == steered.json()
    missing = client.post(f"/api/conversations/{chat['id']}/steer", json={**steer_body, "run_id": "nonexistent-run", "request_key": "other-key"})
    assert missing.status_code == 404
    fresh_steer = client.post(f"/api/conversations/{chat['id']}/steer", json={**steer_body, "request_key": "new-steer-key"})
    assert fresh_steer.status_code == 409 and fresh_steer.json()["code"] == "research_history_conversation_readonly"

    # export._evidence_notes 对已软删知识文档及缺失正文文件优雅降级，不 500。
    ev_deleted, ev_missing = new_id(), new_id()
    with services.sessions.begin() as session:
        session.add(KnowledgeDocument(id="p2-doc-deleted", deleted_at=utcnow()))
        session.add(KnowledgeDocument(id="p2-doc-missing"))
        session.flush()
        session.add(KnowledgeVersion(
            id="p2-ver-deleted", document_id="p2-doc-deleted", root_id=run["id"],
            number=1, category="工程", title="已删知识", body="旧文", action="create",
        ))
        session.add(KnowledgeVersion(
            id="p2-ver-missing", document_id="p2-doc-missing", root_id=run["id"],
            number=1, category="工程", title="缺文件知识", body="",
            body_storage_key="knowledge/versions/does-not-exist.md", action="create",
        ))
        session.flush()
        session.add(Evidence(
            id=ev_deleted, root_id=run["id"], knowledge_version_id="p2-ver-deleted",
            start_offset=0, end_offset=2, quote="旧文",
        ))
        session.add(Evidence(
            id=ev_missing, root_id=run["id"], knowledge_version_id="p2-ver-missing",
            start_offset=0, end_offset=2, quote="缺文",
        ))
        assert session.get(Run, run["id"]) is not None
    with services.sessions() as session:
        notes = list(_evidence_notes(session, [{"evidence_id": ev_deleted}, {"evidence_id": ev_missing}]))
    assert any(ev_deleted in line and "知识版本已删除或不可用" in line for line in notes)
    assert any(ev_missing in line and "知识正文文件缺失" in line for line in notes)


