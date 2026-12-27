"""验证迁移 0072：删表前无损转链、幂等补齐锚定材料、清洗 list_evidence 与 0071 ⇄ 0072 往返。"""

import json
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import MetaData, Table, inspect, text
from sqlalchemy.orm import Session, sessionmaker
from test_api_worker import client as api_client
from test_api_worker import services as api_services

from knowledgeops_agent.harness.tools.policy import ToolPolicyService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.research import deliveries as research_deliveries

client = api_client
services = api_services


def test_retired_evidence_route_404_and_research_excerpt_still_200(client, services):
    assert client.get("/api/evidence/nonexistent-id").status_code == 404
    assert not any("/api/evidence/" in path for path in client.app.openapi()["paths"])

    # 工具策略接口保存不再因历史内置工具报错
    policy = client.get("/api/tools/policy").json()
    assert "builtin:list_evidence" not in policy["enabled"]
    updated = client.patch(
        "/api/tools/policy",
        json={"expected_revision": policy["revision"], "enabled": {"builtin:read_source": True}},
    )
    assert updated.status_code == 200, updated.text

    # 活跃 research_excerpt 路由与预览接口完好可用
    conv = client.post("/api/conversations", json={"title": "摘录回归"}).json()
    task = client.post(
        f"/api/conversations/{conv['id']}/research-task",
        json={"auto_run": False, "operation_id": "op-excerpt", "goal": "核查摘录接口"},
    ).json()
    run = client.post(
        f"/api/conversations/{conv['id']}/messages",
        json={"content": "采集研究摘录", "request_key": str(uuid4())},
    ).json()
    services.jobs.claim("excerpt-worker", run_id=run["id"], generation=run["generation"])
    packet = json.dumps(
        {
            "kind": "workspace_file",
            "title": "实验回执摘要",
            "text": "实验通过：RRF 命中率提升 12%。",
            "start": 0,
            "end": 18,
            "offset_unit": "characters",
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    artifact = services.jobs.save_artifact(
        run["id"], "research_excerpt", packet, worker_id="excerpt-worker"
    )
    resp = client.get(f"/api/research-tasks/{task['id']}/evidence/{artifact}")
    assert resp.status_code == 200, resp.text
    assert resp.json()["title"] == "实验回执摘要"
    assert "RRF 命中率提升 12%" in resp.json()["text"]


def test_0072_rewrites_links_backfills_materials_cleans_tools_and_roundtrips(_test_database_admin):
    _, engine = _test_database_admin
    schema = "retire_ev_" + uuid4().hex
    with engine.connect() as conn, conn.begin() as transaction:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        cfg = Config("alembic.ini")
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, "0071")

        # 1. 造 0071 非空业务数据（在存活表用 ORM 补齐全部默认值，旧表用原生 SQL）
        rr_state = {
            "brief": {
                "goal": "核对[材料一](/api/evidence/ev-src-1)",
                "notes": "对照[知识一](/api/evidence/ev-kb-1)及[丢失](/api/evidence/missing-id-keep)",
            }
        }
        rd_content = {
            "title": "存量成果",
            "diagnosis": "依据[材料二](/api/evidence/ev-src-2)和[知识一](/api/evidence/ev-kb-1)。",
            "recommendations": "保留[未知](/api/evidence/missing-id-keep)。",
            "limitations": "",
            "evidence_ids": ["ev-src-1", "ev-src-2", "ev-kb-1", "art-exp-1"],
            "materials": [
                {"source_id": "s1", "source_version_id": "sv1", "title": "材料一"},
            ],
        }
        cs_ops = [
            {
                "action": "create",
                "title": "草稿一",
                "body": "草稿正文见[材料一](/api/evidence/ev-src-1)。",
            }
        ]
        group_v1 = {
            "id": "materials_read",
            "name": "材料读取",
            "description": "读取材料",
            "tool_ids": ["builtin:list_materials", "builtin:list_evidence", "builtin:read_source"],
            "revision": 1,
            "deleted": False,
        }
        policy_v1 = {
            "id": "default",
            "revision": 1,
            "selection_scope": "local_and_middleware",
            "enabled": {"builtin:read_source": True, "builtin:list_evidence": True},
            "main_tools": ["builtin:read_source", "builtin:list_evidence"],
            "main_tool_groups": None,
            "resolved_main_tools": ["builtin:read_source", "builtin:list_evidence"],
            "tool_epochs": {},
            "main_epochs": {},
        }
        role_v1 = {
            "id": "role1",
            "name": "custom_reader",
            "display_name": "自定义读者",
            "description": "只读核对",
            "system_prompt": "只读。",
            "tools": ["read_source", "list_evidence"],
            "tool_groups": ["materials_read"],
            "resolved_tools": ["read_source", "list_evidence"],
            "skills": [],
            "enabled": True,
            "deleted": False,
            "revision": 1,
            "authorization_epoch": 0,
            "builtin": False,
        }

        with Session(conn) as s:
            s.add_all(
                [
                    db.Source(id="s1", identity_key="k1", title="材料一", kind="text"),
                    db.Source(id="s2", identity_key="k2", title="材料二", kind="text"),
                    db.KnowledgeDocument(id="kd1"),
                    db.Conversation(id="conv1", title="旧聊天"),
                    db.ResearchTask(
                        id="rt1", title="研发任务", main_branch_id="rb1", write_branch_id=None,
                        status="open", control_version=1,
                    ),
                ]
            )
            s.flush()
            s.add_all(
                [
                    db.SourceVersion(
                        id="sv1", source_id="s1", number=1, content_hash="a" * 64, mime_type="text/plain"
                    ),
                    db.SourceVersion(
                        id="sv2", source_id="s2", number=1, content_hash="b" * 64, mime_type="text/plain"
                    ),
                    db.KnowledgeVersion(
                        id="kv1",
                        document_id="kd1",
                        number=1,
                        title="知识文章一",
                        body="不可变磁盘正文",
                        action="create",
                        root_id="run1",
                    ),
                    db.Run(
                        id="run1",
                        root_id="run1",
                        conversation_id="conv1",
                        checkpoint_id="chk1",
                        kind="agent",
                        status="completed",
                        task="测试",
                        input_data={},
                        budgets={},
                        outcome={},
                    ),
                    db.ResearchBranch(id="rb1", task_id="rt1", name="main", head_revision_id="rr1"),
                ]
            )
            s.flush()
            s.add_all(
                [
                    db.SourceSegment(
                        id="seg1", source_version_id="sv1", position=0, start_offset=0, end_offset=6, text="材料一正文。"
                    ),
                    db.SourceSegment(
                        id="seg2", source_version_id="sv2", position=0, start_offset=0, end_offset=6, text="材料二正文。"
                    ),
                    db.ChatMessage(
                        id="msg1",
                        conversation_id="conv1",
                        run_id="run1",
                        role="assistant",
                        content=(
                            "参考[材料一](/api/evidence/ev-src-1)、[文章一](/api/evidence/ev-kb-1)"
                            "与[未知](/api/evidence/missing-id-keep)。"
                        ),
                    ),
                    db.RunArtifact(
                        id="art-exp-1",
                        run_id="run1",
                        kind="research_excerpt",
                        content_hash="c" * 64,
                        _content='{"kind":"experiment","title":"实验回执","text":"ok","start":0,"end":2,"offset_unit":"characters"}',
                    ),
                    db.ResearchRevision(
                        id="rr1",
                        branch_id="rb1",
                        number=1,
                        schema_version=1,
                        state=rr_state,
                        content_hash="d" * 64,
                        actor="user",
                        origin="start",
                        reason="init",
                    ),
                    db.Preference(
                        id="pref1", category="preference", content="回答简洁", scope="global", status="active"
                    ),
                    db.SubagentDefinition(
                        id="role1",
                        name="custom_reader",
                        display_name="自定义读者",
                        description="只读核对",
                        system_prompt="只读。",
                        tools=list(role_v1["tools"]),
                        tool_groups=["materials_read"],
                        resolved_tools=list(role_v1["resolved_tools"]),
                        skills=[],
                        enabled=True,
                        deleted=False,
                        revision=1,
                        authorization_epoch=0,
                    ),
                ]
            )
            if s.get(db.ToolGroup, "materials_read") is None:
                base_group_rev = 1
                group_v1["revision"] = base_group_rev
                s.add(
                    db.ToolGroup(
                        id="materials_read",
                        name="材料读取",
                        description="读取材料",
                        tool_ids=list(group_v1["tool_ids"]),
                        revision=base_group_rev,
                        deleted=False,
                    )
                )
            else:
                g = s.get(db.ToolGroup, "materials_read")
                base_group_rev = int(g.revision) + 1
                group_v1["revision"] = base_group_rev
                g.tool_ids = list(group_v1["tool_ids"])
                g.revision = base_group_rev
                g.deleted = False
            if s.get(db.ToolPolicy, "default") is None:
                base_policy_rev = 1
                policy_v1["revision"] = base_policy_rev
                s.add(db.ToolPolicy(id="default", revision=base_policy_rev, content=policy_v1))
            else:
                p = s.get(db.ToolPolicy, "default")
                base_policy_rev = int(p.revision) + 1
                policy_v1["revision"] = base_policy_rev
                p.revision = base_policy_rev
                p.content = policy_v1
            s.flush()
            # 按 0071 实有列反射写入 changesets，避免当前 ORM 引用 0080 新增列。
            changesets_0071 = Table("changesets", MetaData(), autoload_with=s.connection())
            s.execute(
                changesets_0071.insert().values(
                    id="cs1",
                    root_id="run1",
                    publication_root_id="run1",
                    operations=cs_ops,
                    operation_format=2,
                    revision=1,
                    status="draft",
                    retention_intent="saved",
                    proactive=False,
                    requires_impact_confirmation=False,
                    impact_confirmed=False,
                    workspace_paths={},
                    created_at=db.utcnow(),
                )
            )
            s.add_all(
                [
                    db.ResearchDelivery(
                        id="rd1",
                        branch_id="rb1",
                        source_revision_id="rr1",
                        submit_run_id="run1",
                        status="accepted",
                        drain_state="settled",
                        content=rd_content,
                        blockers=[],
                    ),
                    db.ChangeSetRevision(
                        changeset_id="cs1",
                        revision=1,
                        operation_format=2,
                        operations=cs_ops,
                        content_hash="e" * 64,
                    ),
                    db.MemoryEvidence(
                        id="mev1", preference_id="pref1", message_id="msg1", kind="quote", quote="原话摘录"
                    ),
                    db.SubagentDefinitionRevision(definition_id="role1", revision=1, content=role_v1),
                    db.ToolGroupRevision(group_id="materials_read", revision=base_group_rev, content=group_v1),
                    db.ToolPolicyRevision(policy_id="default", revision=base_policy_rev, content=policy_v1),
                ]
            )
            s.flush()

        # 按 0071 实有列写入，避免当前 ORM 引用 0074 才新增的 series_id 等字段。
        conn.execute(
            text(
                """
                INSERT INTO research_experiments (
                    id, branch_id, source_revision_id, source_control_version, propose_run_id,
                    status, specification, evidence_id, created_at
                ) VALUES (
                    'rexp1', 'rb1', 'rr1', 1, 'run1',
                    'completed', '{"question": "q"}'::jsonb, 'art-exp-1', now()
                );
                INSERT INTO evidence(id, root_id, source_segment_id, start_offset, end_offset, quote, created_at)
                VALUES ('ev-src-1', 'run1', 'seg1', 0, 6, '材料一正文。', now()),
                       ('ev-src-2', 'run1', 'seg2', 0, 6, '材料二正文。', now());
                INSERT INTO evidence(id, root_id, knowledge_version_id, start_offset, end_offset, quote, created_at)
                VALUES ('ev-kb-1', 'run1', 'kv1', 0, 7, '不可变磁盘正文', now());
                INSERT INTO citations(version_id, evidence_id) VALUES ('kv1', 'ev-src-1');
                UPDATE changesets SET validated_evidence_ids = '["ev-src-1"]'::jsonb WHERE id = 'cs1';
                """
            )
        )

        # 执行升级至 0072
        command.upgrade(cfg, "0072")

        # 核验旧表与废列已彻底删除
        inspector = inspect(conn)
        tables = set(inspector.get_table_names())
        assert "citations" not in tables
        assert "evidence" not in tables
        assert "validated_evidence_ids" not in {col["name"] for col in inspector.get_columns("changesets")}

        # 核验 4 处文本/JSONB 无损转链且未知 UUID 保持原样
        msg_content = conn.scalar(text("SELECT content FROM chat_messages WHERE id = 'msg1'"))
        assert msg_content == (
            "参考[材料一](/sources/s1?version=sv1)、[文章一](/knowledge/kd1)"
            "与[未知](/api/evidence/missing-id-keep)。"
        )

        rd_content_after = conn.scalar(text("SELECT content FROM research_deliveries WHERE id = 'rd1'"))
        assert rd_content_after["diagnosis"] == "依据[材料二](/sources/s2?version=sv2)和[知识一](/knowledge/kd1)。"
        assert rd_content_after["recommendations"] == "保留[未知](/api/evidence/missing-id-keep)。"
        assert rd_content_after["materials"] == [
            {"source_id": "s1", "source_version_id": "sv1", "title": "材料一"},
            {"source_id": "s2", "source_version_id": "sv2", "title": "材料二"},
        ]
        assert rd_content_after["source_version_ids"] == ["sv1", "sv2"]
        assert rd_content_after["evidence_ids"] == ["art-exp-1"]

        rr_state_after = conn.scalar(text("SELECT state FROM research_revisions WHERE id = 'rr1'"))
        assert rr_state_after["brief"]["goal"] == "核对[材料一](/sources/s1?version=sv1)"
        assert rr_state_after["brief"]["notes"] == "对照[知识一](/knowledge/kd1)及[丢失](/api/evidence/missing-id-keep)"

        cs_rev_ops = conn.scalar(
            text("SELECT operations FROM changeset_revisions WHERE changeset_id = 'cs1' AND revision = 1")
        )
        cs_ops_after = conn.scalar(text("SELECT operations FROM changesets WHERE id = 'cs1'"))
        assert cs_rev_ops[0]["body"] == "草稿正文见[材料一](/sources/s1?version=sv1)。"
        assert cs_ops_after[0]["body"] == "草稿正文见[材料一](/sources/s1?version=sv1)。"

        # 核验活跃工具组/工具策略/子角色清洗与不可变历史修订保留
        g_row = conn.execute(
            text("SELECT tool_ids, revision FROM tool_groups WHERE id = 'materials_read'")
        ).mappings().one()
        assert g_row["tool_ids"] == ["builtin:list_materials", "builtin:read_source"]
        assert g_row["revision"] == base_group_rev + 1
        g_hist_prev = conn.scalar(
            text("SELECT content FROM tool_group_revisions WHERE group_id = 'materials_read' AND revision = :rev"),
            {"rev": base_group_rev},
        )
        assert "builtin:list_evidence" in g_hist_prev["tool_ids"]

        p_row = conn.execute(text("SELECT revision, content FROM tool_policies WHERE id = 'default'")).mappings().one()
        assert p_row["revision"] == base_policy_rev + 1
        assert "builtin:list_evidence" not in p_row["content"]["enabled"]
        assert p_row["content"]["main_tools"] == ["builtin:read_source"]
        assert p_row["content"]["resolved_main_tools"] == ["builtin:read_source"]
        assert p_row["content"]["tool_epochs"]["builtin:list_evidence"] == 1
        assert p_row["content"]["main_epochs"]["builtin:list_evidence"] == 1
        p_hist_prev = conn.scalar(
            text("SELECT content FROM tool_policy_revisions WHERE policy_id = 'default' AND revision = :rev"),
            {"rev": base_policy_rev},
        )
        assert p_hist_prev["enabled"]["builtin:list_evidence"] is True

        # 升级后可通过业务服务正常读取研发成果（仅含可用 research_excerpt，无僵尸项）与更新工具策略
        sessions = sessionmaker(
            bind=conn, expire_on_commit=False, join_transaction_mode="create_savepoint"
        )
        delivery_after = research_deliveries.get_delivery(sessions, "rt1", "rd1")
        assert len(delivery_after["evidence"]) == 1
        assert delivery_after["evidence"][0]["id"] == "art-exp-1"
        assert delivery_after["evidence"][0]["available"] is True
        assert delivery_after["evidence"][0]["url"] == "/research/rt1/evidence/art-exp-1"
        assert all(item["available"] for item in delivery_after["evidence"])
        saved_policy = ToolPolicyService(sessions).update(
            expected_revision=base_policy_rev + 1, enabled={"builtin:read_source": False}
        )
        assert saved_policy["revision"] == base_policy_rev + 2
        assert saved_policy["enabled"]["builtin:read_source"] is False

        r_row = conn.execute(
            text("SELECT tools, resolved_tools, revision, authorization_epoch FROM subagent_definitions WHERE id = 'role1'")
        ).mappings().one()
        assert r_row["tools"] == ["read_source"]
        assert r_row["resolved_tools"] == ["read_source"]
        assert r_row["revision"] == 2
        assert r_row["authorization_epoch"] == 1
        r_hist_v1 = conn.scalar(
            text("SELECT content FROM subagent_definition_revisions WHERE definition_id = 'role1' AND revision = 1")
        )
        assert "list_evidence" in r_hist_v1["tools"]

        # 核验保护表完好无损
        assert conn.scalar(text("SELECT count(*) FROM memory_evidence WHERE id = 'mev1'")) == 1
        assert conn.scalar(text("SELECT evidence_id FROM research_experiments WHERE id = 'rexp1'")) == "art-exp-1"

        # 核验 0072 -> 0071 -> 0072 精确可逆往返
        command.downgrade(cfg, "0071")
        inspector_down = inspect(conn)
        down_tables = set(inspector_down.get_table_names())
        assert {"evidence", "citations"} <= down_tables
        assert "validated_evidence_ids" in {col["name"] for col in inspector_down.get_columns("changesets")}
        assert "ix_evidence_root_id" in {idx["name"] for idx in inspector_down.get_indexes("evidence")}
        assert len(inspector_down.get_check_constraints("evidence")) == 2
        assert len(inspector_down.get_foreign_keys("evidence")) == 2
        assert inspector_down.get_pk_constraint("citations")["constrained_columns"] == ["version_id", "evidence_id"]
        assert len(inspector_down.get_foreign_keys("citations")) == 2

        command.upgrade(cfg, "0072")
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == "0072"
        assert "evidence" not in set(inspect(conn).get_table_names())
        assert "citations" not in set(inspect(conn).get_table_names())
        transaction.rollback()
