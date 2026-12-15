"""EXEC-37 审查回归：模型剩余配额、自动迭代绑定和 PDF 重试后的正文顺序。"""

import hashlib
import io

import pytest
from fixtures.prompt_layout import runtime_background
from langgraph.checkpoint.memory import InMemorySaver
from pypdf import PdfWriter
from test_pdf_sources import text_pdf
from test_research_execution import BriefReader
from test_research_execution import client as research_client
from test_research_execution import services as research_services
from test_research_experiments import draft, lock, setup_branch

from knowledgeops_agent.app.runs.service import RunStopped
from knowledgeops_agent.app.runs.worker import execute_run
from knowledgeops_agent.harness.runtime.resources import prepare_resources
from knowledgeops_agent.harness.runtime.state import RunContext
from knowledgeops_agent.persistence.models import Run, RunResourceSnapshot
from knowledgeops_agent.sources import pdf

client = research_client
services = research_services


def _start_loop(client, services, tmp_path):
    _, chat, base, node = setup_branch(client, services, tmp_path)
    sid = draft(services, chat, node)["id"]
    lock(client, base, sid)
    start = client.post(
        base + f"/experiment-series/{sid}/auto-loop", json={"operation_id": "go", "action": "start"}
    )
    assert start.is_success, start.text
    config = start.json()["auto_loop_config"]
    return config["budget_root_id"], config["pending_run_id"]


@pytest.mark.parametrize(("ledger_limit", "remaining"), [(3, 2), (4, 3), (80, 47)])
def test_auto_loop_model_controls_match_shared_reservations(
    client, services, tmp_path, ledger_limit, remaining
):
    """A-P1-1：预占实验授权一次，续轮模型看到较小上限的真实余量，最后两次仅允许收尾。"""
    owner, rid = _start_loop(client, services, tmp_path)
    assert owner != rid
    gateway = services.gateway
    gateway.enabled, gateway.client = True, BriefReader()
    reservation = gateway.ledger.reserve(owner, owner, "agent", [], root_limit=ledger_limit)
    gateway.ledger.finish(reservation, error="offline reservation", duration_ms=1)
    result = execute_run(rid, 1, services=services, checkpointer=InMemorySaver())
    assert result["status"] == "completed", result
    [messages] = gateway.client.requests
    controls = runtime_background(messages)["controls"]
    assert controls["models_remaining"] == remaining
    assert controls.get("finalize_now", False) is (remaining <= 2)
    [record] = [r for r in gateway.ledger.records(root_id=owner) if r["run_id"] == rid]
    assert bool(record["request"]["tools"]) is (remaining > 2)
    assert gateway.ledger.summary(owner) == {"root_used": 2, "root_limit": ledger_limit}
    assert not gateway.ledger.records(root_id=rid)


@pytest.mark.parametrize("missing", ["experiment_series_id", "experiment_budget_root_id", "empty_series"])
def test_auto_loop_incomplete_binding_rejected_before_freeze(client, services, tmp_path, missing):
    """A-P2-6：排队身份丢任一字段，不得冻结资源或将本轮当成普通根。"""
    _, rid = _start_loop(client, services, tmp_path)
    assert services.jobs.claim("auto", run_id=rid, generation=1)
    with services.sessions.begin() as session:
        run = session.get(Run, rid)
        binding = run.input_data["research"].copy()
        if missing == "empty_series":
            del binding["experiment_budget_root_id"]
            binding["experiment_series_id"] = ""
        else:
            del binding[missing]
        run.input_data = {**run.input_data, "research": binding}
    context = RunContext(
        run_id=rid, root_id=rid, worker_id="auto", jobs=services.jobs,
        knowledge=services.knowledge, sources=services.sources, gateway=services.gateway,
    )
    with pytest.raises(RunStopped):
        prepare_resources(context)
    assert context.gateway.budget_root_id is None
    with services.sessions() as session:
        assert session.get(RunResourceSnapshot, rid) is None


def test_source_body_freeze_keeps_page_order_after_pdf_retry(client, services, tmp_path, monkeypatch):
    """B-P1-1：第一页 OCR 重试后写入顺序晚于第二页，冻结须与材料库全文逐字节相同。"""
    _, chat, _, node = setup_branch(client, services, tmp_path)
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    writer.append(io.BytesIO(text_pdf()))
    stream = io.BytesIO()
    writer.write(stream)
    vid = services.sources.register_pdf("分页恢复", stream.getvalue())["version_id"]
    first_page = "第一段" * 800 + "第二段"
    responses = iter(["", first_page])
    monkeypatch.setattr(pdf, "_ocr_page", lambda *_: next(responses))
    assert pdf.parse_pdf(services.sources, vid)["status"] == "partial"
    assert pdf.parse_pdf(services.sources, vid)["status"] == "ready"
    content = services.sources.full_content(vid)
    assert [part["page"] for part in content["segments"]] == [1, 1, 2]
    assert content["text"].startswith(first_page + "KnowledgeOps")
    series = draft(services, chat, node, inputs=[
        {"kind": "source_body", "name": "pages.txt", "version_id": vid},
    ])
    [entry] = series["input_manifest"]
    with services.sessions() as session:
        frozen = session.info["file_store"].path(entry["storage_key"]).read_bytes()
    assert frozen == content["text"].encode()
    assert entry["sha256"] == content["body_hash"] == hashlib.sha256(frozen).hexdigest()
