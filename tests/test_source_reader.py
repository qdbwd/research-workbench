"""全文阅读与 L1 材料显式直删：在途运行期阻断，结束后直接删除且不残留旧引用。"""

import pytest

from knowledgeops_agent.app.lifecycle.asset_cleanup import AssetCleaner
from knowledgeops_agent.app.lifecycle.jobs import CleanupJobs
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.persistence import models as db
from knowledgeops_agent.persistence.files import FileStore
from knowledgeops_agent.sources.service import SourceService


def test_full_reader_joins_all_segments_without_creating_evidence(business_sessions, tmp_path):
    sources = SourceService(business_sessions, tmp_path)
    text = '# 标题\n\n' + '完整原文\n' * 1500
    first = sources.import_text('完整.md', text, kind='file')
    sources.import_text('另一个版本', '不是旧版本', kind='web', origin='https://example.org')
    content = sources.full_content(first['version_id'])
    assert content['text'] == text
    assert len(content['segments']) > 1
    assert content['segments'][-1]['end'] == len(text)


def test_remove_source_blocks_active_run_then_deletes_directly_after_settled(business_sessions, tmp_path):
    business_sessions.configure(info={"file_store": FileStore(tmp_path / "ws"), "source_store": FileStore(tmp_path)})
    sources = SourceService(business_sessions, tmp_path)
    source = sources.import_text('被引用材料', '这是历史引用的完整原文')
    jobs = RunService(business_sessions)
    chat = jobs.create_conversation()
    run = jobs.enqueue(chat['id'], '读取材料', request_key='source-reader')
    sources.read_segment(source['segments'][0]['id'], root_id=run['id'])
    reads = [event["data"] for event in jobs.events(run["id"]) if event["kind"] == "source_read"]
    assert reads == [{"source_id": source["id"], "version_id": source["version_id"]}]
    assert sources.evidence_catalog(run["id"]) == []
    cleaner = AssetCleaner(business_sessions, CleanupJobs(business_sessions))
    # 存在未结束运行使用该材料时，禁止删除
    blocked = cleaner.preview('source', source['id'])
    assert not blocked['eligible']
    # 运行结束后允许直删，全量清理版本与证据，重导生成新身份
    with business_sessions.begin() as session:
        row = session.get(db.Run, run['id'])
        row.status, row.finished_at = 'completed', jobs.now()
    preview = cleaner.preview('source', source['id'])
    assert preview['eligible'] and preview['counts'] == {'delete': 1, 'keep': 0}
    result = sources.remove_source(source['id'], expected_version=preview['version'])
    assert result['status'] == 'pending'
    assert sources.list_sources() == []
    assert sources.remove_source(source['id'], expected_version=preview['version'])['id'] == result['id']
    for _ in range(10):
        st = cleaner.jobs.get(result['id'])
        if st['status'] == 'completed':
            break
        cleaner.step(identity=result['id'])
    assert cleaner.jobs.get(result['id'])['status'] == 'completed'
    with pytest.raises(KeyError):
        sources.get_source(source['id'])
    fresh = sources.import_text('再次导入', '这是历史引用的完整原文')
    assert fresh['id'] != source['id']


def test_source_read_normalizes_child_run_id_to_root(business_sessions, tmp_path):
    """误传子 Run ID 读取材料片段时，source_read 事件应归一化记录到根 Run。"""
    business_sessions.configure(info={"file_store": FileStore(tmp_path / "ws"), "source_store": FileStore(tmp_path)})
    sources = SourceService(business_sessions, tmp_path)
    source = sources.import_text('子运行读取材料', '这是子运行触发读取的原文')
    jobs = RunService(business_sessions)
    chat = jobs.create_conversation()
    root = jobs.enqueue(chat['id'], '根任务', request_key='source-root-norm')
    child_id = db.new_id()
    with business_sessions.begin() as session:
        session.add(
            db.Run(
                id=child_id,
                root_id=root['id'],
                parent_id=root['id'],
                conversation_id=chat['id'],
                task='子任务',
                status='running',
                checkpoint_id=db.new_id(),
                input_data={},
                budgets={},
            )
        )
    sources.read_segment(source['segments'][0]['id'], root_id=child_id)
    root_reads = [event["data"] for event in jobs.events(root["id"]) if event["kind"] == "source_read"]
    child_reads = [event["data"] for event in jobs.events(child_id) if event["kind"] == "source_read"]
    assert root_reads == [{"source_id": source["id"], "version_id": source["version_id"]}]
    assert child_reads == []

