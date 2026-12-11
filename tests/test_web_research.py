"""公开网络边界与证据链；网络替身只验证协议，真实联网另留独立记录。"""

import importlib
from unittest.mock import Mock

import httpx
import pytest

from knowledgeops_agent.sources.service import SourceService


def test_synthetic_dns_is_resolved_publicly_without_allowing_literal_private_ip(monkeypatch):
    module = importlib.import_module("knowledgeops_agent.sources.web")
    monkeypatch.setattr(
        module.socket,
        "getaddrinfo",
        lambda *_args, **_kwargs: [(None, None, None, None, ("198.18.2.97", 443))],
    )
    fallback = Mock(return_value=["151.101.0.223"])
    monkeypatch.setattr(module, "resolve_public_dns", fallback)
    assert module.resolve_addresses("docs.python.org", 443) == ["151.101.0.223"]
    fallback.assert_called_once_with("docs.python.org")
    assert module.resolve_addresses("198.18.2.97", 443) == ["198.18.2.97"]
    assert fallback.call_count == 1


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "http://127.0.0.1",
        "http://169.254.169.254",
        "http://[::1]",
        "https://user:password@example.org",
        "http://2130706433",
        "http://10.0.0.1",
        "http://example.org:8000",
        "http://[::ffff:127.0.0.1]",
    ],
)
def test_private_or_non_public_targets_never_reach_transport(url):
    module = importlib.import_module("knowledgeops_agent.sources.web")
    called = Mock()
    reader = module.PublicWebReader(transport=httpx.MockTransport(called))
    with pytest.raises(ValueError):
        reader.fetch(url)
    called.assert_not_called()


def test_public_address_is_pinned_and_redirect_is_rechecked():
    module = importlib.import_module("knowledgeops_agent.sources.web")
    seen = []

    def transport(request):
        seen.append(request)
        assert request.url.host == "93.184.215.14"
        assert request.headers["host"] == "example.org"
        assert request.extensions["sni_hostname"] == "example.org"
        return httpx.Response(302, headers={"location": "http://127.0.0.1/private"})

    reader = module.PublicWebReader(
        resolver=lambda host, port: ["93.184.215.14"] if host == "example.org" else [host],
        transport=httpx.MockTransport(transport),
    )
    with pytest.raises(ValueError, match="public"):
        reader.fetch("https://example.org/article")
    assert len(seen) == 1


def test_mixed_public_private_dns_and_oversized_response_are_rejected():
    module = importlib.import_module("knowledgeops_agent.sources.web")
    reader = module.PublicWebReader(resolver=lambda *_: ["93.184.215.14", "10.0.0.4"])
    with pytest.raises(ValueError, match="public"):
        reader.fetch("https://example.org")
    reader = module.PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        max_bytes=100,
        transport=httpx.MockTransport(lambda _: httpx.Response(200, text="a" * 101)),
    )
    with pytest.raises(ValueError, match="size"):
        reader.fetch("https://example.org")


def test_search_discovery_is_not_evidence_and_page_cache_preserves_snapshot(
    business_sessions, tmp_path
):
    from knowledgeops_agent.app.runs.service import RunService

    module = importlib.import_module("knowledgeops_agent.sources.web")
    sources = SourceService(business_sessions, tmp_path)
    jobs = RunService(business_sessions)
    conv_id = jobs.create_conversation("网页抓取测试")["id"]
    html = (
        b"<html><head><title>Recovery guide</title></head><body><article><h1>Recovery</h1><p>"
        + (
            b"A committed operation must not be repeated on recovery. The durable receipt records its result. "
            * 5
        )
        + b"</p></article></body></html>"
    )
    fetches = []

    def response(request):
        fetches.append(request)
        return httpx.Response(200, content=html, headers={"content-type": "text/html"})

    searcher = Mock(
        return_value=[
            {
                "title": "Recovery guide",
                "href": "https://example.org/guide",
                "body": "discovery only",
            }
        ]
    )
    service = module.WebResearchService(
        sources,
        reader=module.PublicWebReader(
            resolver=lambda *_: ["93.184.215.14"], transport=httpx.MockTransport(response)
        ),
        searcher=searcher,
    )
    discovered = service.search("durable recovery")
    assert discovered[0]["status"] == "not_read"
    assert "evidence_id" not in discovered[0] and sources.list_sources() == []

    # 1A 契约：工具 read_web 默认落 L3 临时网页快照并支持同会话缓存复用，绝不污染 L1 材料库。
    first_snap = service.read("https://example.org/guide", root_id="research-one", conversation_id=conv_id)
    again_snap = service.read("https://example.org/guide", root_id="research-two", conversation_id=conv_id)
    assert len(fetches) == 1 and again_snap["cached"] is True
    assert first_snap["snapshot_id"] == again_snap["snapshot_id"]
    assert "committed operation" in first_snap["content"]
    assert sources.list_sources() == []

    # 显式导入材料 import_url 仍直接入 L1 材料库、缓存复用且不保留原始 HTML 文件。
    first_source, cached_first = service.import_url("https://example.org/guide", root_id="research-one")
    again_source, cached_again = service.import_url("https://example.org/guide", root_id="research-two")
    assert cached_first is False and cached_again is True
    assert first_source["version_id"] == again_source["version_id"]
    assert [item["id"] for item in sources.list_sources()] == [first_source["id"]]
    assert sources.list_sources(root_id="research-one")[0]["id"] == first_source["id"]
    assert sources.list_sources(root_id="research-two")[0]["id"] == first_source["id"]
    assert "committed operation" in sources.full_content(first_source["version_id"])["text"]
    assert not first_source["original_available"]
    with pytest.raises(ValueError, match="no retained original"):
        sources.original(first_source["version_id"])


def test_empty_extraction_and_search_failure_are_not_successful_sources(
    business_sessions, tmp_path
):
    from knowledgeops_agent.app.runs.service import RunService

    module = importlib.import_module("knowledgeops_agent.sources.web")
    sources = SourceService(business_sessions, tmp_path)
    conv_id = RunService(business_sessions).create_conversation("空页面测试")["id"]
    reader = module.PublicWebReader(
        resolver=lambda *_: ["93.184.215.14"],
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200, text="<html><body></body></html>", headers={"content-type": "text/html"}
            )
        ),
    )
    service = module.WebResearchService(
        sources, reader=reader, searcher=Mock(side_effect=TimeoutError("private diagnostic")), sleep=lambda _: None,
    )
    with pytest.raises(ValueError, match="网页搜索暂不可用.*read_web") as failure:
        service.search("test")
    assert "private diagnostic" not in str(failure.value)
    with pytest.raises(ValueError, match="extract"):
        service.read("https://example.org/empty", root_id="root", conversation_id=conv_id)
    assert sources.list_sources() == []
