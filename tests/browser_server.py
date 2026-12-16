"""浏览器验收专用 API：独立临时 schema/原件目录，无真实模型、无 Redis 投递。

仅由 Playwright 启动。结束时只移除此进程创建的 UUID schema，不连接业务库
或验收账本。数据库结构使用正式 Alembic 迁移，页面与接口均使用生产实现。
"""

import os
import shutil
import signal
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import uvicorn
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from knowledgeops_agent.app.application import create_app
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.app.services import Services
from knowledgeops_agent.core.config import Settings
from knowledgeops_agent.diagnostics.reports import ReportService
from knowledgeops_agent.harness.models.gateway import ModelGateway, ModelLedger, prepare_accounting
from knowledgeops_agent.knowledge.service import KnowledgeService
from knowledgeops_agent.persistence.models import Run, RunEvent
from knowledgeops_agent.sources.service import SourceService


def main():
    admin = create_engine(os.environ["TEST_DATABASE_URL"])
    if admin.url.database != "knowledgeops_test":
        raise RuntimeError("browser tests require the isolated knowledgeops_test database")
    schema = "browser_" + uuid4().hex
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(admin.url, connect_args={"options": f"-csearch_path={schema} -clock_timeout=5000 -cstatement_timeout=15000"})
    protected = os.getenv("BROWSER_TEST_MODE") == "protected"
    limiter_redis = None
    jobs = None
    try:
        with engine.begin() as connection:
            config = Config("/workspace/alembic.ini")
            config.set_main_option("script_location", "/workspace/migrations")
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        prepare_accounting(engine)
        sessions = sessionmaker(engine, expire_on_commit=False)
        with TemporaryDirectory(prefix="knowledgeops-browser-") as storage:
            from knowledgeops_agent.core.resources import bundled_resource
            from knowledgeops_agent.harness.skills.management import SkillManagement
            from knowledgeops_agent.persistence.files import FileStore

            # 管理测试只修改隔离副本，不能向项目真实 skills 上传、更新或移除包。
            skill_root = Path(storage) / "skills"
            skill_root.mkdir()
            original_skills = bundled_resource("skill-seeds")
            for directory in original_skills.iterdir():
                if not directory.name.startswith(".") and directory.is_dir() and (directory / "SKILL.md").is_file():
                    shutil.copytree(directory, skill_root / directory.name, symlinks=True)
            if (original_skills / "availability.json").is_file():
                shutil.copyfile(original_skills / "availability.json", skill_root / "availability.json")
            os.environ["SKILLS_DIRECTORY"] = str(skill_root)
            os.environ["MCP_DIRECTORY"] = str(Path(storage) / "mcp")
            (Path(storage) / "mcp").mkdir()
            # 备份记录使用夹具目录：不读取本机真实归档，也不写 artifacts。
            backups = Path(storage) / "backups"
            verified = backups / "fixture000001"
            (verified / "operations").mkdir(parents=True)
            (verified / "manifest.json").write_text(
                '{"format": 3, "created_at": "2026-10-24T00:00:00Z"}', encoding="utf-8")
            (verified / "operations" / "op1.json").write_text(
                '{"id": "op1", "kind": "backup", "state": "complete", "phase": "complete"}',
                encoding="utf-8")
            (verified / "restore-verification.json").write_text(
                '{"database": "restore_fixture", "checks": {"hashes": true, "references": true}}',
                encoding="utf-8")
            broken = backups / "fixture000000"
            (broken / "operations").mkdir(parents=True)
            (broken / "operations" / "op0.json").write_text(
                '{"id": "op0", "kind": "backup", "state": "failed"}', encoding="utf-8")
            os.environ["BACKUP_ARTIFACT_ROOT"] = str(backups)
            SkillManagement(sessions, skill_root).adopt_existing()
            sessions.configure(info={"file_store": FileStore(Path(storage) / "workspace")})
            jobs, knowledge = RunService(sessions), KnowledgeService(sessions)
            sources = SourceService(sessions, Path(storage))
            settings = Settings(
                _env_file=None,
                model_calls_enabled=False,
                database_url=os.environ["TEST_DATABASE_URL"],
                accounting_database_url=os.environ["TEST_DATABASE_URL"],
                celery_broker_url="redis://redis:6379/15",
                runtime_redis_url="redis://redis:6379/15",
                auth_enabled=protected,
                auth_admin_username="admin",
                auth_admin_password=os.environ["BROWSER_TEST_PASSWORD"] if protected else "",
                auth_admin_password_hash="",
                auth_session_secret=uuid4().hex,
                rate_limit_enabled=True,
                model_fallback_enabled=os.getenv("BROWSER_TEST_MODE") in {"operations", "protected"},
                model_fallback_model="reserve",
                rate_limit_login_per_minute=3 if protected else 10,
                rate_limit_write_per_minute=1 if protected else 30,
                workspace_root=Path(storage) / "workspace",
                source_storage_root=Path(storage),
                sandbox_enabled=os.environ.get("KNOWLEDGEOPS_TEST_SANDBOX") == "1",
            )
            # 只在本进程记录批准通知；测试显式消费时走真实 worker 和 sandbox，不投递共享 Redis。
            pending_experiments = set()

            class BrowserServices(Services):
                def dispatch_research_experiment(self, attempt_id):
                    if not self.settings.sandbox_available:
                        return False
                    pending_experiments.add(attempt_id)
                    return True

            services = BrowserServices(
                settings,
                engine,
                sessions,
                jobs,
                knowledge,
                sources,
                ModelGateway(ModelLedger(engine, scope=schema), enabled=False, client=None),
            )
            if protected:
                from knowledgeops_agent.persistence.redis import database_namespace, redis_client

                prefix = database_namespace(engine)
                limiter_redis = redis_client(settings.runtime_redis_url)
                services.runtime_redis = limiter_redis
            outputs = settings.workspace_root / 'outputs'
            outputs.mkdir(parents=True, exist_ok=True)
            (outputs / 'reader-example.py').write_text('def example():\n    value = 1\n    return value\n', encoding='utf-8')
            (outputs / 'reader-note.md').write_text('# 完整文档预览\n\n这是可阅读的完整Markdown正文。', encoding='utf-8')
            from knowledgeops_agent.sources.deliveries import DeliveryService

            delivered = outputs / '已交付笔记.md'
            delivered.write_text('# 交付时的正文\n\n后续工作文件变化不影响这份结果。', encoding='utf-8')
            DeliveryService(sessions, settings.workspace_root).present(
                ['outputs/已交付笔记.md'], run_id='browser-delivery', root_id='browser-delivery', call_id='seed')
            delivered.write_text('后来修改的工作内容，不能出现在固定交付中。', encoding='utf-8')
            sources.import_text('网页阅读示例', '## 保存的网页正文\n\n这是抓取时的固定正文，不会随网站修改而改变。\n\n'
                                '```python\nresult = graph.invoke(inputs, config)\n```\n\n'
                                '| 状态 | 含义 |\n| --- | --- |\n| ready | 可以读取 |\n',
                                kind='web', origin='https://example.org/reader', body_format='markdown')
            source = sources.import_text(
                "预算规则原始材料",
                "根任务预算为 40 次请求。主 Agent 与研究子 Agent 共享该预算，重试也计入。",
            )
            conversation = jobs.create_conversation("固定浏览器验收")
            run = jobs.enqueue(
                conversation["id"],
                "整理共享预算规则，先预览",
                request_key=str(uuid4()),
                publication_mode="preview",
            )
            jobs.claim("browser-seed", run_id=run["id"], generation=run["generation"])
            evidence = sources.read_segment(source["segments"][0]["id"], root_id=run["id"])
            draft = knowledge.create_draft(
                run["id"],
                [
                    {
                        "action": "create",
                        "title": "Agent 共享预算规则",
                        "category": "Agent 工程",
                        "tags": ["预算", "运行控制"],
                        "body": "## 为什么需要共享预算\n\n主任务和子任务不能分别领取整套额度。根任务的 40 次请求由主 Agent、研究子 Agent 和重试共同消耗。"
                        + evidence["citation"]
                        + "\n\n例如主 Agent 使用 12 次，研究者使用 8 次，则剩余 20 次。",
                    }
                ],
            )
            # 长事件夹具覆盖分页/导出边界，不发出真实模型请求。
            with sessions.begin() as session:
                row = session.get(Run, run["id"])
                for _ in range(1001):
                    row.event_sequence += 1
                    session.add(
                        RunEvent(
                            run_id=row.id,
                            sequence=row.event_sequence,
                            kind="model_delta",
                            data={"text": "字"},
                        )
                    )
            jobs.finish(
                run["id"],
                "browser-seed",
                outcome={
                    "kind": "draft_ready",
                    "answer": "草稿已准备好，请审阅。",
                    "draft_ids": [draft["id"]],
                },
            )
            # 仅隔离浏览器夹具：确定性用量用于贯通账本、API和百分比展示，无模型请求。
            reservation = services.gateway.ledger.reserve(
                run["id"],
                run["id"],
                "agent",
                {
                    "capacity": services.gateway.capacity.measure(
                        {"messages": [{"role": "user", "content": "fixture"}]}
                    )
                },
            )
            services.gateway.ledger.finish(
                reservation,
                response={"content": "offline browser fixture"},
                usage={"input_tokens": 131072, "output_tokens": 10, "total_tokens": 131082},
            )
            jobs.save_artifact(run["id"], "context_original", "分页原文证据" * 1200)
            reports = ReportService(sessions)
            report = reports.create(
                {"kind": "business", "expected_count": 1, "model": "offline browser fixture"}
            )
            reports.append(
                report["id"],
                "K01-single-1",
                {
                    "case_id": "K01",
                    "title": "浏览器固定评估",
                    "mode": "single",
                    "attempt": 1,
                    "run": {
                        **run,
                        "outcome": {"answer": "原始回答：40次。" + evidence["citation"]},
                    },
                    "checks": {"fact": True},
                    "hard_checks": {"citation_resolves": True},
                    "citations": [{"id": evidence["source_version_id"], "object_link": evidence["object_link"]}],
                    "drafts": [],
                    "children": [],
                    "models": [],
                    "events": [],
                    "metrics": {"model_requests": 0},
                    "judge": {"score": 100, "supported": True},
                },
            )
            if os.getenv("BROWSER_TEST_MODE") in {"operations", "protected"}:
                from fixtures.operations import seed_operations

                seed_operations(jobs, services.gateway.ledger)
            app = create_app(services=services, publish_jobs=False)
            from fixtures.learning_provider import LearningProvider
            from langgraph.checkpoint.memory import InMemorySaver

            from knowledgeops_agent.app.runs.worker import execute_run

            offline_provider, offline_saver = LearningProvider(), InMemorySaver()
            async_provider = None
            input_providers = {}

            @app.post("/api/__offline/research-experiment/history/{task_id}")
            def seed_experiment_history(task_id: str):
                from fixtures.research_experiment_provider import historical_result

                from knowledgeops_agent.app.runs.control import lock_control
                from knowledgeops_agent.persistence.models import ResearchExperiment
                from knowledgeops_agent.research.deliveries import for_task

                spec, result = historical_result()
                with sessions.begin() as session:
                    lock_control(session)
                    task, branch = for_task(session, task_id)
                    owner = session.scalars(select(Run.id).where(
                        Run.kind == "research_start", Run.conversation_id == task.home_conversation_id,
                        Run.outcome["research_task_id"].as_string() == task_id,
                    )).one()
                    row = ResearchExperiment(
                        id=str(uuid4()), branch_id=branch.id, source_revision_id=branch.head_revision_id,
                        source_control_version=task.control_version, propose_run_id=owner, status="completed",
                        specification=spec, receipt={"output": result},
                    )
                    session.add(row)
                    return {"id": row.id}

            @app.post("/api/__offline/research-experiment/execute/{attempt_id}")
            def consume_experiment(attempt_id: str):
                from fastapi import HTTPException

                from knowledgeops_agent.app.runs.worker import execute_research_experiment

                if not settings.sandbox_available or attempt_id not in pending_experiments:
                    raise HTTPException(409, "实验未获批准或未启用隔离执行器")
                pending_experiments.remove(attempt_id)
                execute_research_experiment(attempt_id, services=services)
                return {"id": attempt_id}

            @app.post("/api/__offline/research-experiment/run/{run_id}")
            def execute_research_experiment_scenario(
                run_id: str, source_id: str, attempt: str | None = None, series_id: str | None = None,
            ):
                from fixtures.research_experiment_provider import ResearchExperimentProvider

                from knowledgeops_agent.app.runs.worker import open_checkpointer

                run = jobs.get_run(run_id)
                if not run["input"].get("research"):
                    raise ValueError("offline experiment requires a research run")
                provider = ResearchExperimentProvider(sources.get_source(source_id), attempt=attempt, series_id=series_id)
                services.gateway.client, services.gateway.enabled = provider, True
                try:
                    result = execute_run(run_id, run["generation"], services=services,
                                         worker_id="browser-research-experiment")
                    with open_checkpointer(services) as saver:
                        assert saver.get_tuple({"configurable": {"thread_id": run["checkpoint_id"]}}) is not None
                    return result
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/research-delivery/{run_id}")
            def execute_research_delivery_offline(
                run_id: str, with_evidence: bool = False, map_node_id: str | None = None,
                with_object: bool = False,
            ):
                import json

                from fixtures.execution_provider import ExecutionProvider
                from langchain_core.messages import AIMessageChunk

                evidence_ids = []
                version_ids = []
                diagnosis = "正确材料可能在截断时被移除。"

                class DeliveryProvider(ExecutionProvider):
                    resolved = False

                    def stream(self, messages, **kwargs):
                        if map_node_id and (evidence_ids or version_ids) and not self.resolved:
                            self.resolved = True
                            yield AIMessageChunk("", tool_call_chunks=[{
                                "name": "update_research_map", "id": "browser-fixed-map-node", "index": 0,
                                "args": json.dumps({
                                    "action": "save", "node_id": map_node_id, "status": "resolved",
                                    "reason": "核对固定压测记录后完成验证。",
                                    "node_reason": "验证窗口在固定证据的限流范围以内。",
                                    "conclusion": "固定压测已核对。" + "按渠道对照恢复时间并核验限流窗口。" * 12,
                                    "evidence_ids": evidence_ids,
                                }, ensure_ascii=False),
                            }])
                            return
                        yield AIMessageChunk("", tool_call_chunks=[{
                            "name": "submit_research_delivery", "id": "browser-research-result", "index": 0,
                            "args": json.dumps({
                                "title": "定位检索与生成故障", "diagnosis": diagnosis, "evidence_ids": evidence_ids,
                                "recommendations": "复核候选与最终上下文，再决定是否重排。",
                                "limitations": "离线夹具暂无人工标注。", "source_version_ids": version_ids,
                            }, ensure_ascii=False),
                        }])

                run = jobs.get_run(run_id)
                if not run["input"].get("research"):
                    raise ValueError("offline delivery requires a research run")
                if with_object:
                    source = sources.import_text("压测记录", "连接池峰值为八十。", conversation_id=run["conversation_id"])
                    observed = sources.read_segment(source["segments"][0]["id"], root_id=run["id"])
                    version_ids.append(observed["source_version_id"])
                    diagnosis = "峰值参见" + observed["object_link"]
                if with_evidence:
                    source = sources.import_text("固定压测样本", "生产前的固定压测数据显示：100ms 以内完成限流。",
                                                 conversation_id=run["conversation_id"])
                    observed = sources.read_segment(source["segments"][0]["id"], root_id=run["id"])
                    version_ids.append(observed["source_version_id"])
                    diagnosis = f"**固定压测结论**，原始来源 {observed['object_link']}。"
                services.gateway.client, services.gateway.enabled = DeliveryProvider(), True
                try:
                    return execute_run(run_id, run["generation"], services=services, checkpointer=offline_saver,
                                       worker_id="browser-research-delivery")
                finally:
                    services.gateway.enabled = False

            @app.post('/api/__offline/conversation-browsing-seed')
            def seed_conversation_browsing():
                """只在隔离测试服务器准备长历史；不启动模型、worker或正常会话。"""
                from datetime import UTC, datetime, timedelta

                from knowledgeops_agent.app.conversations import touch_messages
                from knowledgeops_agent.persistence.models import ChatMessage, Conversation

                token = uuid4().hex[:10]
                now = datetime.now(UTC)
                with sessions.begin() as session:
                    for index in range(17):
                        conversation = Conversation(title=f'浏览测试-{token}-{index:02d}', created_at=now)
                        session.add(conversation)
                        session.flush()
                        root = str(uuid4())
                        session.add(Run(id=root, root_id=root, checkpoint_id=root, conversation_id=conversation.id,
                            task='离线目录样例', status='completed', budgets={}, input_data={}, outcome={}))
                        session.flush()
                        session.add(ChatMessage(conversation_id=conversation.id, run_id=root, role='user', content='目录中的正文'))
                        touch_messages(session, conversation.id, activity_at=now - timedelta(minutes=18-index))
                    session.add(Conversation(title=f'仅材料-{token}'))
                    long = Conversation(title=f'长对话-{token}', created_at=now)
                    session.add(long)
                    session.flush()
                    anchor_id = str(uuid4())
                    for index in range(46):
                        root = str(uuid4())
                        session.add(Run(id=root, root_id=root, checkpoint_id=root, conversation_id=long.id,
                            conversation_sequence=index+1, execution_sequence=index+1, task='离线历史样例',
                            status='completed', budgets={}, input_data={}, outcome={}))
                        session.flush()
                        for role in ('user', 'assistant'):
                            identity = anchor_id if index == 17 and role == 'assistant' else str(uuid4())
                            content = f'{role} 第{index:02d}轮\n\n' + ('保留原始正文，支持跨页连续阅读。\n\n' * 3)
                            if identity == anchor_id:
                                content += f'独有命中词-{token}'
                            session.add(ChatMessage(id=identity, conversation_id=long.id, run_id=root, role=role,
                                content=content, user_sequence=index+1, created_at=now + timedelta(seconds=index),
                                protocol_payload={'private': f'不公开的协议-{token}'} if role == 'assistant' else None))
                    touch_messages(session, long.id, activity_at=now)
                    return {'conversation_id': long.id, 'anchor_id': anchor_id, 'token': token}

            @app.post('/api/__offline/application-activity-seed')
            def seed_application_activity(background_failures: bool = False):
                """准备跨页面活动样例；只写隔离 schema，不启动模型或 worker。

                直接落 Run 的展示字段（status/outcome/result_version）复现真实状态机结果，
                队列、审批和恢复动作仍指向原页面，种子本身不冒充执行或批准。
                """
                from datetime import UTC, datetime

                from knowledgeops_agent.app.conversations import touch_messages
                from knowledgeops_agent.persistence.models import (
                    ChatMessage,
                    CleanupJob,
                    Conversation,
                    ExtensionOperation,
                    Run,
                    RunReadReceipt,
                )

                token = uuid4().hex[:8]
                now = datetime.now(UTC)
                identities = {}
                with sessions.begin() as session:
                    def new_conversation(title):
                        row = Conversation(title=f'{title}-{token}',
                            creation_key=f'offline-activity:{token}:{title}')
                        session.add(row)
                        session.flush()
                        return row

                    def new_run(conversation, key, status, *, sequence=1, outcome=None,
                                result_version=0, parent=None):
                        identity = str(uuid4())
                        session.add(Run(id=identity, root_id=parent or identity, parent_id=parent,
                            checkpoint_id=identity, conversation_id=conversation.id,
                            conversation_sequence=sequence, execution_sequence=sequence,
                            task=f'{key}-{token}', status=status, budgets={}, input_data={},
                            outcome=outcome or {}, result_version=result_version,
                            result_at=now if result_version else None))
                        session.flush()
                        identities[key] = identity
                        return identity

                    def read_receipt(run_id, version):
                        session.add(RunReadReceipt(run_id=run_id, version=version, updated_at=now))

                    # 1) 待处理三类：批准、回答、执行结果未知；均带结果版本即同时"未读"。
                    approval_conversation = new_conversation('活动-批准')
                    new_run(approval_conversation, 'approval', 'interrupted',
                        outcome={'kind': 'waiting_approval'}, result_version=1)
                    new_run(new_conversation('活动-回答'), 'input', 'waiting_input',
                        outcome={'kind': 'waiting_input'}, result_version=1)
                    new_run(new_conversation('活动-未知'), 'unknown', 'interrupted',
                        outcome={'kind': 'execution_unknown'}, result_version=1)

                    # 2) 进行中：根运行加一个运行中的子任务，并落一条用户消息使会话在侧栏目录可见。
                    active_conversation = new_conversation('活动-进行')
                    active = new_run(active_conversation, 'active', 'running')
                    new_run(active_conversation, 'active_child', 'running', sequence=2, parent=active)
                    session.add(ChatMessage(conversation_id=active_conversation.id, run_id=active,
                        role='user', content=f'active-{token}'))
                    touch_messages(session, active_conversation.id, activity_at=now)

                    # 3) 新结果：结果版本 3、回执停在 1；标为已读只推进回执，不动任务状态。
                    unread = new_run(new_conversation('活动-未读'), 'unread', 'completed',
                        outcome={'kind': 'completed'}, result_version=3)
                    read_receipt(unread, 1)

                    # 4) 历史终态已读：迁移初始化后的形态，不应再出现在"新结果"。
                    history = new_run(new_conversation('活动-已读'), 'history', 'completed',
                        outcome={'kind': 'completed'}, result_version=1)
                    read_receipt(history, 1)

                    # 5) 整组关注原因：根为等待批准，但最早一个子任务才是"执行结果待核对"，
                    #    页面只展示最近三个子摘要时也不能把这个原因漏掉。
                    aggregate_conversation = new_conversation('活动-聚合')
                    aggregate = new_run(aggregate_conversation, 'aggregate', 'interrupted',
                        outcome={'kind': 'waiting_approval'}, result_version=1)
                    for index in range(2, 7):
                        new_run(aggregate_conversation, f'aggregate_child_{index}',
                            'interrupted' if index == 2 else 'completed',
                            sequence=index, outcome={'kind': 'execution_unknown'} if index == 2 else {'kind': 'completed'},
                            parent=aggregate)

                    # 6) 后台操作失败：会话删除作业与 MCP 准备，各自链接回原管理入口。
                    if background_failures:
                        cleanup = CleanupJob(target_kind='conversation', target_id=approval_conversation.id,
                            status='failed', phase='files', summary={'title': f'后台删除未完成-{token}'},
                            last_error='offline fixture')
                        operation = ExtensionOperation(kind='mcp_candidate', target=token, status='failed',
                            parameters={'package': '@offline/fixture'}, error_code='offline_fixture')
                        session.add_all([cleanup, operation])
                        session.flush()
                        identities.update(failed_cleanup=cleanup.id, failed_mcp=operation.id)
                return {'token': token, **identities}

            @app.delete('/api/__offline/application-activity-seed/{token}')
            def clear_application_activity(token: str):
                """清理该用例的会话和失败作业，释放伪造的串行领取占位。"""
                from sqlalchemy import delete, select

                from knowledgeops_agent.app.conversations import touch_directory
                from knowledgeops_agent.persistence.models import (
                    ChatMessage,
                    CleanupJob,
                    Conversation,
                    ExtensionOperation,
                )

                with sessions.begin() as session:
                    conversations = session.scalars(select(Conversation.id).where(
                        Conversation.creation_key.startswith(f'offline-activity:{token}:', autoescape=True),
                    )).all()
                    session.execute(delete(CleanupJob).where(
                        CleanupJob.target_kind == 'conversation',
                        CleanupJob.last_error == 'offline fixture',
                        CleanupJob.target_id.in_(conversations),
                        CleanupJob.summary['title'].astext == f'后台删除未完成-{token}',
                    ))
                    session.execute(delete(ExtensionOperation).where(
                        ExtensionOperation.kind == 'mcp_candidate',
                        ExtensionOperation.target == token,
                        ExtensionOperation.error_code == 'offline_fixture',
                    ))
                    session.execute(delete(ChatMessage).where(
                        ChatMessage.conversation_id.in_(conversations),
                    ))
                    session.execute(delete(Run).where(Run.conversation_id.in_(conversations)))
                    session.execute(delete(Conversation).where(Conversation.id.in_(conversations)))
                    touch_directory(session)
                return {'cleared': True}

            @app.post('/api/__offline/application-activity-complete/{run_id}')
            def complete_application_activity(run_id: str):
                """把运行推进到终态并产生新结果版本；用于验证"不导航也能收到变化"。"""
                from datetime import UTC, datetime

                from knowledgeops_agent.app.activity import record_result

                with sessions.begin() as session:
                    run = session.get(Run, run_id)
                    if run is None:
                        raise ValueError('offline activity fixture does not exist')
                    run.status = 'completed'
                    record_result(session, run, 'finished', datetime.now(UTC))
                    return {'id': run.id, 'result_version': run.result_version}

            @app.post('/api/__offline/mcp-preparation/{operation_id}')
            def execute_mcp_preparation(operation_id: str):
                # 仅测试入口推进同一生产消费者；真实Redis投递另有独立集成验收。
                from knowledgeops_agent.app.runs.worker import prepare_mcp
                from knowledgeops_agent.harness.mcp.management import MCPManagement

                row = MCPManagement(sessions).get(operation_id)
                return prepare_mcp(operation_id, row['attempts'], services=services)

            @app.post('/api/__offline/mcp-cleanup')
            def execute_mcp_cleanup():
                from knowledgeops_agent.harness.mcp.management import MCPManagement

                return MCPManagement(sessions).maintain(expire=False)

            @app.post("/api/__offline/memory-classifier/{mode}")
            def configure_memory_classifier(mode: str):
                # 仅测试服务器可配置替身；生产应用没有此路由，绝不创建供应商客户端。
                from langchain_core.messages import AIMessage

                if mode not in {"disabled", "success", "invalid"}:
                    raise ValueError("unknown offline memory classifier mode")

                class MemoryClassifier:
                    def invoke(self, messages, **kwargs):
                        return AIMessage(
                            '{"category_id":null,"new_category":"编程学习"}'
                            if mode == "success" else '{"category_id":"invalid","new_category":null}'
                        )

                services.gateway.client = MemoryClassifier()
                services.gateway.enabled = mode != "disabled"
                return {"mode": mode, "provider": "test-double"}

            @app.post("/api/__offline/memory-worker/{run_id}")
            def execute_memory_classifier(run_id: str):
                run = jobs.get_run(run_id)
                if run["kind"] != "memory_classification":
                    raise ValueError("offline memory worker requires a classification run")
                return execute_run(run_id, run["generation"], services=services,
                                   worker_id="offline-memory-classifier")

            @app.post("/api/__offline/assets-ready")
            def assets_ready_offline():
                return {"ready": True}

            @app.post("/api/__offline/asset-cleanup/{identity}")
            def advance_asset_offline(identity: str):
                # 只改变隔离夹具中的调度时钟，仍执行生产清理作业和文件操作。
                services.lifecycle.assets.get_job(identity)
                for _ in range(100):
                    row = services.lifecycle.assets.get_job(identity)
                    if row["status"] in {"completed", "failed"}:
                        return row
                    services.lifecycle.advance(identity)
                raise ValueError("asset cleanup did not converge")

            @app.post("/api/__offline/version-seed", response_model=list[dict[str, str]])
            def seed_source_versions():
                token = str(uuid4())
                versions = [sources.import_text("历史材料", f"第{n}版材料 {token}", origin=token) for n in range(1, 4)]
                return [{"id": row["id"], "version_id": row["version_id"]} for row in versions]

            @app.post("/api/__offline/knowledge-deletion-seed")
            def seed_knowledge_deletion_offline():
                token = str(uuid4())

                def publish(title, body):
                    draft = knowledge.create_draft("deletion-fixture:" + token,
                        [{"action": "create", "title": title, "body": body}])
                    knowledge.publish(draft["id"], idempotency_key=str(uuid4()),
                        user_approval=True, expected_revision=draft["revision"])
                    return {**knowledge.get_document(draft["operations"][0]["document_id"]), "changeset_id": draft["id"]}

                free = publish("可删除文章 " + token, "# 无依赖正文\n这是隔离验收数据。")
                kept = publish("有引用文章 " + token, "# 被引用的完整正文\n此版本应继续可读。")
                owner = publish("引用文章 " + token,
                    f"[固定版本](/knowledge/{kept['id']}?version={kept['version_id']})")
                assets_ready_offline()
                return {"free": free, "kept": kept, "owner": owner}

            @app.post("/api/__offline/asset-seed")
            def seed_asset_offline():
                token = str(uuid4())
                material = sources.import_text("独立材料 " + token, "正文 " + token)
                protected = sources.import_text("有引用材料 " + token, "被引用正文 " + token)
                sources.import_text("引用者 " + token, f"[固定正文](/sources/{protected['id']}?version={protected['version_id']})")
                name = "可删除交付 " + token + ".md"
                (outputs / name).write_text("# 本次交付\n" + token, encoding="utf-8")
                delivery = DeliveryService(sessions, settings.workspace_root).present(["outputs/" + name],
                    run_id=token, root_id=token, call_id="seed")[0]
                assets_ready_offline()
                return {"source": material, "protected": protected, "delivery": delivery}

            @app.post("/api/__offline/material-alias-seed")
            def seed_material_alias_offline():
                import base64
                import hashlib
                import json

                from knowledgeops_agent.harness.browser.capture import SCREENSHOT_KIND, artifact_key
                from knowledgeops_agent.persistence.models import RunArtifact, utcnow

                chat = jobs.create_conversation("显式提升产物验收")
                run = jobs.enqueue(chat["id"], "研究输出全文", request_key=str(uuid4()))
                jobs.claim("material-seed", run_id=run["id"], generation=run["generation"])
                body = "完整引用正文\n" + "中间内容保持原样。\n" * 800 + "全文最后一行也能核对。"
                identity = jobs.save_artifact(run["id"], "tool_result", body)
                url = f"/runs/{run['id']}/artifacts/{identity}"
                # 按生产格式准备一张最小有效 PNG 截图产物用于验证 PNG 仅保存到工作区
                png_bytes = base64.b64decode(
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                )
                png_sha = hashlib.sha256(png_bytes).hexdigest()
                png_key = artifact_key(run["id"], png_sha)
                png_meta = json.dumps(
                    {
                        "storage_key": png_key,
                        "sha256": png_sha,
                        "bytes": len(png_bytes),
                        "mime_type": "image/png",
                        "url": "https://example.org/screenshot",
                        "title": "离线浏览器截图",
                        "location": "离线浏览器截图",
                    },
                    ensure_ascii=False,
                    sort_keys=True,
                )
                png_meta_hash = hashlib.sha256(png_meta.encode()).hexdigest()
                with sessions.begin() as session:
                    store = session.info["file_store"]
                    store.put_bytes(png_key, png_bytes, session=session, purpose=SCREENSHOT_KIND)
                    png_row = RunArtifact(
                        run_id=run["id"],
                        kind=SCREENSHOT_KIND,
                        content_hash=png_meta_hash,
                        content_storage_key=png_key,
                        _content=png_meta,
                    )
                    session.add(png_row)
                    session.flush()
                    png_id = png_row.id
                # 再准备一个已过期的未提升产物用于验证 410 温和空态卡片
                expired_id = jobs.save_artifact(run["id"], "tool_result", "已过期过程缓存")
                with sessions.begin() as session:
                    row = session.get(RunArtifact, expired_id)
                    row._content = ""
                    row.content_storage_key = None
                    row.expired_at = utcnow()
                jobs.finish(run["id"], "material-seed", outcome={"kind": "prepared"})
                return {
                    "conversation_id": chat["id"],
                    "run_id": run["id"],
                    "artifact_id": identity,
                    "url": url,
                    "png_url": f"/runs/{run['id']}/artifacts/{png_id}",
                    "expired_url": f"/runs/{run['id']}/artifacts/{expired_id}",
                    "length": len(body),
                }

            @app.post("/api/__offline/object-links")
            def seed_object_links() -> dict[str, str]:
                import hashlib
                from datetime import timedelta

                from knowledgeops_agent.persistence.models import WebSearchSnapshot, utcnow

                token = str(uuid4())

                def publish(title, body, relations):
                    draft = knowledge.create_draft(token, [
                        dict(action="create", title=title, body=body, relations=relations),
                    ])
                    knowledge.approve(draft["id"])
                    return knowledge.publish(draft["id"], idempotency_key=str(uuid4()))["document_ids"][0]

                other = publish("故障恢复与演练", "恢复前应核对已提交的版本。", [])
                source = sources.import_text("连接池配置手册",
                    f"## 连接池配置\n\n[恢复手册](/knowledge/{other})\n\n" + "核对各渠道的并发配额。\n\n" * 200 + "全文结束",
                    body_format="markdown")
                old = sources.import_text("过期版本", "旧版记录 " + token)
                link = f"[配置依据](/sources/{source['id']}?version={source['version_id']})"
                stale = f"[旧版材料](/sources/{old['id']}?version={old['version_id']})"
                article = publish("支付网关容量评审", f"## 容量基线\n\n扩容前请核对{link}。\n\n历史记录见{stale}。",
                                  [{"target_id": other, "label": "恢复与演练"}])
                chat = jobs.create_conversation("评审资料核对")
                seeded = jobs.enqueue(chat["id"], "请核对资料出处", request_key=token)
                jobs.claim("object-links", run_id=seeded["id"], generation=seeded["generation"])
                url, text = "https://example.org/guide", "网页快照正文"
                with sessions.begin() as session:
                    session.add(WebSearchSnapshot(
                        id=token, conversation_id=chat["id"], run_id=seeded["id"], root_run_id=seeded["id"],
                        url=url, canonical_url=url, canonical_url_sha256=hashlib.sha256(url.encode()).hexdigest(),
                        title="参考网页", domain="example.org", authority_tier="primary", content_kind="html",
                        content_text=text, content_sha256=hashlib.sha256(text.encode()).hexdigest(),
                        char_count=len(text), expires_at=utcnow() + timedelta(days=1),
                    ))
                answer = f"请结合{link}、[知识文章](/knowledge/{article})和[网页快照](/api/web-snapshots/{token})核对容量。"
                jobs.finish(seeded["id"], "object-links", outcome={"answer": answer})
                return dict(article=article, other=other, link=link, old=old["id"], stale=stale, chat=chat["id"])

            @app.post("/api/__offline/chat-citation-seed")
            def seed_chat_citations(preview_files: bool = False):
                chat = jobs.create_conversation("运维试点引用验收")
                seeded = jobs.enqueue(chat["id"], "变更审批及检查要求是什么？", request_key=str(uuid4()))
                jobs.claim("citation-seed", run_id=seeded["id"], generation=seeded["generation"])
                materials = [
                    ("紧急变更规程", "值班人员应当回看风险记录。\n当班负责人必须事前批准。\n审批结果须登记。",
                     "当班负责人必须事前批准。"),
                    ("值班操作手册：变更完成后的监控与核对说明", "等待操作执行完成。\n核对错误率和业务探针。\n记录结果。",
                     "核对错误率和业务探针。"),
                ]
                citations = []
                for title, body, _quote in materials:
                    material = sources.import_text(title, body)
                    observed = sources.read_segment(
                        material["segments"][0]["id"], root_id=seeded["id"],
                    )
                    citations.append(observed["object_link"])
                answer = "请核对" + "和".join(citations) + "。"
                if preview_files:
                    files = DeliveryService(sessions, settings.workspace_root)
                    path = f"outputs/exec21-{seeded['id']}.md"
                    files.store.put(path, "# 核对记录\n\n| 指标 | 实际值 |\n| --- | --- |\n| 连接池 | 30 |\n")
                    delivery, = files.present([path], run_id=seeded["id"], root_id=seeded["id"], call_id="preview")
                    answer += f"\n\n[固定交付]({delivery['url']}) · [工作区原文](/api/workspace/download?path={path})"
                jobs.finish(seeded["id"], "citation-seed", outcome={"answer": answer})
                return {"conversation_id": chat["id"]}

            @app.post("/api/__offline/lifecycle-seed")
            def seed_lifecycle_offline(temporary: bool = False):
                # 删除场景拥有自己的会话，不能破坏其他浏览器用例共用的种子。
                chat = jobs.create_conversation("生命周期删除夹具")
                seeded = jobs.enqueue(chat["id"], "保留独立知识草稿", request_key=str(uuid4()))
                jobs.claim("lifecycle-seed", run_id=seeded["id"], generation=seeded["generation"])
                independent = sources.import_text("生命周期独立资料", "删除聊天时，独立来源与草稿继续保留。")
                evidence = sources.read_segment(independent["segments"][0]["id"], root_id=seeded["id"])
                saved = knowledge.create_draft(seeded["id"], [{
                    "action": "create", "title": "生命周期保留规则", "category": "Agent 工程", "tags": [],
                    "body": "独立资料不随聊天删除。 " + evidence["citation"],
                }], independently_saved=True)
                jobs.finish(seeded["id"], "lifecycle-seed", outcome={
                    "answer": "草稿已经保存。", "answer_origin": "application_receipt", "draft_ids": [saved["id"]],
                })
                if temporary:
                    attachment = sources.import_text("会话导入材料", "三层模型下直接归属材料库", conversation_id=chat["id"])
                    draft = knowledge.create_draft(seeded["id"], [{"action": "create", "title": "本次对话草稿", "body": "默认归属草稿库"}])
                    chat = {**chat, "temporary_source_id": attachment["id"], "temporary_draft_id": draft["id"]}
                return chat

            @app.post("/api/__offline/batch-a-ui")
            def seed_batch_a_ui():
                from datetime import timedelta

                from knowledgeops_agent.persistence.models import (
                    EvolutionChange,
                    EvolutionJob,
                    new_id,
                    utcnow,
                )

                now = utcnow()
                chat = jobs.create_conversation("批次 A · 支付网关证据核对")
                review_ids = [new_id() for _ in range(6)]
                with sessions.begin() as session:
                    for index, identity in enumerate(review_ids):
                        stamp = now - timedelta(days=45 if index == 1 else 0, seconds=index * 15)
                        session.add(Run(id=identity, root_id=identity, checkpoint_id=identity, conversation_id=chat["id"],
                                        kind="evolution_review", origin="system", status="completed", budgets={},
                                        task=f"批次 A 后台复盘 {index + 1}", input_data={"job_type": "skill_review"},
                                        created_at=stamp, finished_at=stamp + timedelta(seconds=9.12),
                                        event_sequence=3 if index == 0 else 0))
                    session.flush()
                    for index, run_id in enumerate(review_ids):
                        stamp = session.get(Run, run_id).created_at
                        job_id = new_id()
                        session.add(EvolutionJob(id=job_id, run_id=run_id, conversation_id=chat["id"],
                                                 job_type="skill_review", trigger_kind="manual", status="completed",
                                                 created_at=stamp, finished_at=stamp + timedelta(seconds=9.12)))
                        session.flush()
                        if index in {0, 2}:
                            session.add(EvolutionChange(
                                job_id=job_id, conversation_id=chat["id"], idempotency_key=new_id(),
                                target_kind="skill" if index == 0 else "memory", target_id="deep-research" if index == 0 else None,
                                action="patch" if index == 0 else "create", review_state="applied" if index == 0 else "pending_review",
                                applied_revision=4 if index == 0 else None, created_at=stamp,
                                diff_summary={
                                    "reason": "在材料访问受限时明确标注不可读片段。",
                                    **({"unified_diff": "--- a/SKILL.md\n+++ b/SKILL.md\n@@ -115,1 +115,2 @@\n 核对证据\n+ 标出不可读片段。"}
                                       if index == 0 else {"after": {"content": "较大界面改造先核对交互预览。"}}),
                                },
                                evidence_refs={"quote": "请附原文引用并标明缺失证据。"},
                            ))
                    for sequence, kind, delta in [(1, "queued", 0), (2, "started", 0.12), (3, "finished", 9.12)]:
                        session.add(RunEvent(run_id=review_ids[0], sequence=sequence, kind=kind,
                                             created_at=now + timedelta(seconds=delta),
                                             data={"status": {"queued": "queued", "started": "running", "finished": "completed"}[kind]}))
                ledger = services.gateway.ledger
                model = ledger.reserve(review_ids[0], review_ids[0], "skill_evolution_review",
                                       {"messages": [{"role": "user", "content": "核对素材引用"}]})
                ledger.finish(model, response={"content": "固定复盘证据"}, usage={"total_tokens": 16676}, duration_ms=9040)
                return {"run_id": review_ids[0], "conversation_id": chat["id"]}

            @app.post("/api/__offline/exec14/{width}")
            def seed_exec14(width: int):
                """通过真实表和记忆服务准备双槽、普通复盘、历史整理与安全拦截。"""
                from datetime import timedelta

                from knowledgeops_agent.memory.service import MemoryService
                from knowledgeops_agent.persistence.models import (
                    EvolutionChange,
                    EvolutionJob,
                    Preference,
                    new_id,
                    utcnow,
                )

                suffix = f"（{width}px）"
                memories = MemoryService(sessions)
                user = memories.create("讲解机制时先给原理和实例" + suffix, scope="global", topic="",
                                       category="correction")
                system = memories.create("保存点前先刷新数据库" + suffix, scope="global", topic="",
                                         category="correction", memory_slot="system")
                goal = memories.create("跨渠道幂等目标" + suffix, scope="global", topic="", category="goal")
                memories.create("解释支付压测时核对连接池" + suffix, scope="topic",
                                topic="支付网关压测", category="behavior")
                title = "支付网关高可用压测复盘" + suffix
                chat = jobs.create_conversation(title)
                now = utcnow()
                with sessions.begin() as session:
                    stale = session.get(Preference, goal["id"])
                    stale.confirmed_at = now - timedelta(days=40)
                    stale.review_after = now - timedelta(days=10)
                    rows = [
                        ("combined_review", "completed", "pending_review", "单次复盘修改对话结构"),
                        ("skill_review", "failed", "rejected", "安全扫描拦截"),
                        ("curator", "completed", "pending_review", "整理发现重叠的长期记忆"),
                        ("curator", "completed", "pending_review", "较早整理建议仍待审核"),
                        ("curator", "completed", "approved", "已应用的整理历史"),
                        ("memory_review", "completed", "applied", "自动应用的复盘修订"),
                    ]
                    for index, (kind, status, state, reason) in enumerate(rows):
                        run_id, job_id = new_id(), new_id()
                        stamp = now - timedelta(minutes=index)
                        conversation_id = None if kind == "curator" else chat["id"]
                        session.add(Run(id=run_id, root_id=run_id, checkpoint_id=run_id,
                                        conversation_id=conversation_id, task=reason, kind="evolution_review",
                                        origin="system", status=status, budgets={}, finished_at=stamp,
                                        input_data={"job_type": kind}, created_at=stamp))
                        session.flush()
                        session.add(EvolutionJob(
                            id=job_id, run_id=run_id, conversation_id=conversation_id,
                            job_type=kind, trigger_kind="curator_schedule" if kind == "curator" else "manual",
                            status=status, created_at=stamp, finished_at=stamp,
                            error_message="复盘模型响应未通过结构校验" if status == "failed" else None,
                        ))
                        session.flush()
                        session.add(EvolutionChange(
                            job_id=job_id, conversation_id=conversation_id, target_kind="memory",
                            target_id=user["id"], review_state=state, created_at=stamp,
                            action=("deprecate" if state == "approved" else "merge")
                            if kind == "curator" else "update",
                            applied_revision=user["revision"] if state in {"approved", "applied"} else None,
                            idempotency_key=f"curator:{job_id}:0" if kind == "curator" else new_id(),
                            diff_summary={"reason": reason + suffix, "before": {"content": "旧说明"},
                                          "after": {"content": "先给根因和数据指标"}},
                            evidence_refs={"quote": "先讲根因，再讲取舍"} if index == 0 else {},
                            security_scan_result={"reasons": ["检测到疑似凭据模式"]} if index == 1 else {},
                        ))
                return {"user": user, "system": system, "title": title, "suffix": suffix}

            @app.post("/api/__offline/task-details-seed")
            def seed_task_details_offline():
                from langchain_core.messages import AIMessage

                chat = jobs.create_conversation("任务摘要与按需诊断")
                seeded = jobs.enqueue(chat["id"], "整理一份可独立查看的笔记", request_key=str(uuid4()))
                if not jobs.claim("details-seed", run_id=seeded["id"], generation=seeded["generation"]):
                    raise ValueError("offline task details fixture could not claim its queued run")
                path = "outputs/任务结果-" + seeded["id"] + ".md"
                (settings.workspace_root / path).write_text("# 已交付正文\n\n诊断过期后仍然可读。", encoding="utf-8")
                delivery = DeliveryService(sessions, settings.workspace_root).present(
                    [path], run_id=seeded["id"], root_id=seeded["id"], call_id="details-file")[0]
                saved = knowledge.create_draft(seeded["id"], [{"action": "create", "title": "独立保留的笔记草稿", "body": "用户可以继续编辑。"}], independently_saved=True)
                jobs.append_event(seeded["id"], "tool_started", {"name": "read_source", "tool_call_id": "details-read"})
                jobs.append_event(seeded["id"], "tool_finished", {"name": "read_source", "tool_call_id": "details-read", "status": "success", "content": "只在诊断显示的工具原文"})
                reservation = services.gateway.ledger.reserve(seeded["id"], seeded["id"], "agent", [{"role": "user", "content": "只在诊断显示的完整请求"}])
                services.gateway.ledger.finish(reservation, response=AIMessage("固定诊断夹具响应").model_dump(mode="json"))
                jobs.finish(seeded["id"], "details-seed", outcome={"answer": "笔记及草稿已经保存。", "answer_origin": "application_receipt", "draft_ids": [saved["id"]]})
                return {"run_id": seeded["id"], "conversation_id": chat["id"], "delivery": delivery}

            @app.post("/api/__offline/task-details/{run_id}/expire")
            def expire_task_details_offline(run_id: str):
                from datetime import timedelta

                from knowledgeops_agent.persistence.models import utcnow

                # 仅隔离验收推进到期时间，实际删除仍执行正式清理器和真实PG保存器。
                with sessions.begin() as session:
                    row = session.get(Run, run_id)
                    if row is None or row.status != "completed":
                        raise ValueError("fixture must be a completed task")
                    row.details_expires_at = utcnow() - timedelta(days=1)
                job = services.lifecycle.details.admit(run_id)
                for _ in range(300):
                    result = services.lifecycle.jobs.get(job["id"])
                    if result["status"] in {"completed", "failed"}:
                        return {"status": result["status"], "phase": result["phase"], "error": result["last_error"]}
                    services.lifecycle.advance(job["id"])
                raise ValueError("offline detail cleanup did not converge")

            @app.post("/api/__offline/lifecycle/{conversation_id}")
            def advance_lifecycle_offline(conversation_id: str):
                # 仅在隔离浏览器夹具里替代后台时钟；执行正式清理器及真实PG保存器。
                from sqlalchemy import select

                from knowledgeops_agent.persistence.models import CleanupJob

                with sessions() as session:
                    job_id = session.scalar(select(CleanupJob.id).where(
                        CleanupJob.target_kind == "conversation", CleanupJob.target_id == conversation_id))
                if job_id is None:
                    raise ValueError("accept deletion through the normal API first")
                for _ in range(300):
                    result = services.lifecycle.jobs.get(job_id)
                    if result["status"] in {"completed", "failed"}:
                        return {"status": result["status"], "phase": result["phase"], "error": result["last_error"]}
                    services.lifecycle.advance(job_id)
                raise ValueError("offline cleanup did not converge")

            @app.post("/api/__offline/mcp-input/{run_id}")
            def execute_mcp_input_offline(run_id: str):
                from test_mcp_input_continuation import configure

                run = jobs.get_run(run_id)
                if run_id not in input_providers:
                    temporary = Path(storage) / "mcp-input" / run_id
                    temporary.mkdir(parents=True)
                    input_providers[run_id] = configure(services, temporary / "protocol.log", url_mode=True)
                services.gateway.client, services.gateway.enabled = input_providers[run_id], True
                try:
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-mcp-input")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/mcp-review/{run_id}")
            def execute_mcp_review_offline(run_id: str):
                from fixtures.execution_provider import MCPReviewProvider

                services.gateway.client, services.gateway.enabled = MCPReviewProvider(), True
                try:
                    run = jobs.get_run(run_id)
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-mcp-review")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/async/{run_id}")
            def execute_async_offline(run_id: str):
                # 仅测试应用暴露：人工逐步投递，生产图/服务保存等待和结果通知。
                nonlocal async_provider
                from test_async_run_graph import ConcurrentProvider

                from knowledgeops_agent.harness.subagents.async_tools import ASYNC_TOOLS
                from knowledgeops_agent.harness.subagents.registry import SubagentRegistry
                from knowledgeops_agent.harness.tools.policy import ToolPolicyService

                if async_provider is None:
                    SubagentRegistry(services.sessions).create(name="offline-reader", display_name="测试读者",
                        description="独立核对边界", system_prompt="只报告本子任务结果。", tools=[], skills=[], enabled=True)
                    policy = ToolPolicyService(services.sessions)
                    policy.update(expected_revision=policy.get()["revision"],
                                  enabled={f"builtin:{tool.name}": True for tool in ASYNC_TOOLS})
                    async_provider = ConcurrentProvider(services, mode="implicit")
                services.gateway.client, services.gateway.enabled = async_provider, True
                try:
                    run = jobs.get_run(run_id)
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-async")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/file-approval/{run_id}")
            def execute_file_approval_offline(run_id: str):
                from fixtures.reliability_provider import FileApprovalProvider
                from test_workspace_runtime import enable

                enable(services.sessions)
                services.gateway.client, services.gateway.enabled = FileApprovalProvider(), True
                try:
                    run = jobs.get_run(run_id)
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-file-approval")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/file/{run_id}")
            def execute_file_offline(run_id: str):
                from unittest.mock import patch

                from fixtures.reliability_provider import FileProvider
                from sqlalchemy import select

                from knowledgeops_agent.persistence.files import FileStore
                from knowledgeops_agent.persistence.models import FileOperation

                services.gateway.client, services.gateway.enabled = FileProvider(), True
                try:
                    with services.sessions() as session:
                        receipt = session.scalar(select(FileOperation.id).where(FileOperation.root_id == run_id))
                    if receipt is None:
                        from knowledgeops_agent.harness.permissions.settings import (
                            ExecutionSettings,
                        )
                        from knowledgeops_agent.harness.tools.catalog import tool_options
                        from knowledgeops_agent.harness.tools.policy import ToolPolicyService

                        policy = ToolPolicyService(services.sessions)
                        policy.update(expected_revision=policy.get()["revision"],
                                      enabled={item["id"]: True for item in tool_options() if item["condition"] == "workspace"})
                        settings = ExecutionSettings(services.sessions)
                        conversation_id = jobs.get_run(run_id)["conversation_id"]
                        settings.update(conversation_id, expected_revision=settings.get(conversation_id)["revision"],
                                        permission_mode="auto_review")
                        target = services.settings.workspace_root / "work/review.txt"
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_text("old")
                        original = FileStore.replace

                        def fail(store, key, data):
                            if key == "work/review.txt":
                                raise ConnectionError("offline file confirmation failure")
                            return original(store, key, data)

                        run = jobs.get_run(run_id)
                        with patch.object(FileStore, "replace", fail):
                            failed = execute_run(run_id, run["generation"], services=services,
                                                 checkpointer=offline_saver, worker_id="browser-file")
                        if failed["status"] != "failed":
                            return failed
                        jobs.resume(run_id)
                    run = jobs.get_run(run_id)
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-file")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/exec18/research/{task_id}/legacy-brief", status_code=201)
            def seed_legacy_research_brief(task_id: str, body: dict):
                from fixtures.research_revisions import append_legacy_brief

                return append_legacy_brief(services, {"id": task_id}, body["brief"], branch_id=body["branch_id"])

            @app.post("/api/__offline/exec18/research-focus/{run_id}")
            def update_research_focus_offline(run_id: str, body: dict):
                from types import SimpleNamespace

                from knowledgeops_agent.research.tools import set_research_focus

                worker = "browser-exec18-focus"
                row = jobs.get_run(run_id)
                claimed = jobs.claim(worker, run_id=run_id, generation=row["generation"])
                if not claimed:
                    raise ValueError("fixture research run could not be claimed")
                context = SimpleNamespace(run_id=run_id, root_id=run_id, worker_id=worker, jobs=jobs)
                runtime = SimpleNamespace(context=context, tool_call_id="exec18-focus")
                focus = set_research_focus.func(
                    phase="investigation", reason="离线验证对话维护简报", runtime=runtime, **body,
                )
                return {"focus": focus, "run": jobs.get_run(run_id)}

            @app.post("/api/__offline/exec18/unknown/{run_id}")
            def mark_unknown_for_delete(run_id: str):
                from knowledgeops_agent.persistence.models import CommandExecution

                with jobs.sessions.begin() as session:
                    session.add(CommandExecution(root_id=run_id, run_id=run_id, tool_call_id="exec18-unknown",
                        fingerprint="a" * 64, request={}, authority_epoch=0, status="unknown"))
                return {"created": True}

            @app.post("/api/__offline/exec16/{run_id}/{phase}")
            def advance_chat_thread(run_id: str, phase: str):
                """推进确定性执行边界；会话事件仍由真实 PG 投影生成。"""
                from types import SimpleNamespace

                from knowledgeops_agent.app.runs.guidance import apply_decision, deliveries

                worker = "browser-exec16"
                first, second = "camera-first", "camera-second"
                run = jobs.get_run(run_id)
                if phase == "start":
                    claimed = jobs.claim(worker, run_id=run_id, generation=run["generation"])
                    if not claimed:
                        raise ValueError("fixture run was not claimable")
                    jobs.append_event(run_id, "model_started", {"call_id": first})
                    jobs.append_event(run_id, "reasoning_delta", {"call_id": first, "text": "先核对线上配置。"})
                    jobs.append_event(run_id, "model_finished", {"call_id": first})
                    jobs.append_event(run_id, "tool_started", {"call_id": "inspect", "name": "读取配置", "summary": "服务超时参数"})
                elif phase == "apply":
                    jobs.append_event(run_id, "tool_finished", {"call_id": "inspect", "name": "读取配置", "content": "timeout: 30"})
                    jobs.append_event(run_id, "tool_skipped", {"call_id": "old-step", "name": "旧步骤"})
                    context = SimpleNamespace(jobs=jobs, root_id=run_id, worker_id=worker)
                    for delivery in deliveries(jobs, run_id):
                        if delivery["status"] == "pending":
                            apply_decision(context, delivery, {"mode": "ask", "published_ids": []})
                    jobs.append_event(run_id, "model_started", {"call_id": second})
                    jobs.append_event(run_id, "reasoning_delta", {"call_id": second, "text": "按补充要求切换到灰度环境。"})
                    jobs.append_event(run_id, "model_delta", {"call_id": second, "text": "先给出灰度环境的摘要"})
                elif phase == "stop":
                    if not run["cancel_requested"]:
                        raise ValueError("fixture stop must be requested through the production route")
                    visible = jobs.abort_model_stream(run_id, second, pending_kind="", pending_text="")
                    jobs.finish(run_id, worker, status="cancelled", aborted_response=(second, visible))
                elif phase == "finish":
                    jobs.append_event(run_id, "tool_finished", {"call_id": "inspect", "name": "读取配置", "content": "timeout: 30"})
                    jobs.finish(run_id, worker, outcome={"kind": "answered", "answer": "已经完成核对。"})
                elif phase == "context":
                    capacity = services.gateway.capacity
                    receipt = services.gateway.ledger.reserve(run_id, run_id, "agent", {"capacity": {
                        "model_window": capacity.context_window, "working_window": capacity.working_window,
                    }})
                    services.gateway.ledger.finish(receipt, usage={
                        "input_tokens": capacity.working_window, "output_tokens": 0,
                    })
                else:
                    raise ValueError("unknown chat fixture phase")
                return jobs.get_run(run_id)

            @app.post("/api/__offline/exec16-cleanup/{conversation_id}")
            def cleanup_chat_thread_fixture(conversation_id: str):
                """即使用例断言失败，也释放此隔离会话的模拟 Worker 槽。"""
                with sessions() as session:
                    rows = session.execute(select(Run.id, Run.status, Run.worker_id).where(
                        Run.conversation_id == conversation_id, Run.parent_id.is_(None),
                        Run.status.in_(("queued", "running", "paused", "waiting_input", "waiting_children", "interrupted")),
                    )).all()
                for run_id, status, worker_id in rows:
                    job = jobs.cancel(run_id)
                    if job["status"] == "running" and status == "running" and worker_id:
                        jobs.finish(run_id, worker_id, status="cancelled")
                return {"cleaned": len(rows)}

            @app.post("/api/__offline/question/{run_id}")
            def execute_question_offline(run_id: str, three_options: bool = False):
                from fixtures.reliability_provider import QuestionsProvider

                provider = QuestionsProvider()
                if three_options:
                    provider.options.append("按章节区分读者")
                services.gateway.client, services.gateway.enabled = provider, True
                try:
                    run = jobs.get_run(run_id)
                    return execute_run(run_id, run["generation"], services=services,
                                       checkpointer=offline_saver, worker_id="browser-question")
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/execute/{run_id}")
            def execute_offline(run_id: str):
                # 只有测试API拥有此入口。用生产worker/图执行一个指定运行，不访问真实供应商。
                from fixtures.subagent_dispatch import execute_family

                services.gateway.client, services.gateway.enabled = offline_provider, True
                try:
                    run = jobs.get_run(run_id)
                    return execute_family(
                        run_id,
                        run["generation"],
                        services=services,
                        checkpointer=offline_saver,
                        worker_id="browser-offline",
                    )
                finally:
                    services.gateway.enabled = False

            @app.post("/api/__offline/execution/{run_id}")
            def execute_command_offline(run_id: str, lose_receipt: bool = False, simple: bool = False):
                from fixtures.execution_provider import ExecutionProvider

                from knowledgeops_agent.harness.permissions.receipts import CommandJournal
                from knowledgeops_agent.harness.tools.catalog import tool_options
                from knowledgeops_agent.harness.tools.policy import ToolPolicyService

                policy = ToolPolicyService(sessions)
                policy.update(
                    expected_revision=policy.get()["revision"],
                    enabled={
                        item["id"]: True
                        for item in tool_options()
                        if item["condition"] == "workspace"
                    },
                )
                provider = ExecutionProvider("git status --short") if simple else ExecutionProvider()
                services.gateway.client, services.gateway.enabled = provider, True
                original = CommandJournal.finish
                if lose_receipt:

                    def fail_receipt(*args):
                        raise RuntimeError("offline fault after side effect")

                    CommandJournal.finish = fail_receipt
                try:
                    current = jobs.get_run(run_id)
                    return execute_run(
                        run_id,
                        current["generation"],
                        services=services,
                        checkpointer=offline_saver,
                        worker_id="browser-execution",
                    )
                finally:
                    CommandJournal.finish = original
                    services.gateway.enabled = False

            uvicorn.run(
                app,
                host="127.0.0.1",
                port=8002 if protected else 8001,
                log_level="warning",
            )
    finally:
        try:
            if jobs is not None:
                jobs.close_mcp_sessions()
        finally:
            if limiter_redis is not None:
                # 仅回收本实例 UUID schema 产生的限流键。
                for key in limiter_redis.scan_iter(match=prefix + ":ratelimit:v1:*"):
                    limiter_redis.unlink(key)
                limiter_redis.close()
            engine.dispose()
            with admin.begin() as connection:
                connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
            admin.dispose()


def _terminate(_signum, _frame):
    # Uvicorn 退出时会重新抛出收到的信号，让 Python 展开 finally 回收测试 schema。
    raise SystemExit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _terminate)
    main()
