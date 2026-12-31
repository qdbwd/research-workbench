"""在线编辑真实 HTTP/PG/文件契约与复盘回滚资格。"""

import pytest
import yaml
from test_skill_management_api import client as client
from test_skill_management_api import services as services
from test_skill_management_api import skill_directory as skill_directory

from knowledgeops_agent.evolution.service import change_view
from knowledgeops_agent.harness.skills.imports import FRONTMATTER
from knowledgeops_agent.persistence.models import (
    EvolutionChange,
    Preference,
    SkillPackageState,
    new_id,
    utcnow,
)

URL = "/api/skills/field-notes"
RAW = b"---\nname: field-notes\ndescription: 'Original notes'\ncompatibility: offline\nmetadata:\n  version: '2'\n---\nFirst notes\n"


@pytest.fixture
def installed(client):
    staged = client.post(
        "/api/skills/imports",
        files=[
            ("files", ("SKILL.md", RAW)),
            ("files", ("references/checklist.md", b"Checklist\n")),
            ("files", ("source.py", b"pass\n")),
            ("files", ("references/bytes.md", b"\xff")),
        ],
    )
    assert staged.status_code == 201, staged.text
    identity = staged.json()["id"]
    assert client.post(f"/api/skills/imports/{identity}/commit").json()["revision"] == 1


def patch(client, **fields):
    return client.patch(
        URL + "/content", json={"expected_revision": 1, "content": "Revised", **fields}
    )


def test_edit_and_save_package_without_losing_other_resources(client, installed, skill_directory):
    first = client.get(URL).json()
    assert first["body"] == "First notes\n" and first["content"] == RAW.decode()
    noop = patch(client, content=first["body"], description=first["description"])
    assert noop.status_code == 200, noop.text
    assert noop.json() == {"skill": first, "path": "SKILL.md", "changed": False}
    assert [r["revision"] for r in client.get(URL + "/revisions").json()] == [1]
    # 此处跨行水平线为正文，不得误解析为身份、用途或行为说明。
    body = "---\n## 新说明\n保持原来证据。\n"
    saved = patch(client, description="核对原始记录", content=body.replace("\n", "\r\n"))
    assert saved.status_code == 200, saved.text
    data = saved.json()
    assert (
        set(data) == {"path", "skill", "changed"} and data["changed"] and data["path"] == "SKILL.md"
    )
    detail = data["skill"]
    assert detail == client.get(URL).json()
    assert (
        detail["body"] == body
        and detail["description"] == "核对原始记录"
        and detail["revision"] == 2
    )
    assert yaml.safe_load(FRONTMATTER.match(detail["content"])[1]) == {
        **yaml.safe_load(FRONTMATTER.match(RAW.decode())[1]),
        "description": "核对原始记录",
    }
    folder = skill_directory / "field-notes"
    assert (folder / "source.py").read_bytes() == b"pass\n"
    assert (folder / "references/bytes.md").read_bytes() == b"\xff"
    main = (folder / "SKILL.md").read_bytes()
    assert patch(client, content="Late edit").status_code == 409
    mark = client.patch(
        URL + "/protection", json={"expected_revision": 2, "protection_level": "pinned"}
    )
    assert mark.status_code == 200
    resource = patch(
        client, expected_revision=3, path="references/checklist.md", content="原始凭证\n"
    )
    assert resource.status_code == 200 and resource.json()["skill"]["revision"] == 4
    assert (folder / "SKILL.md").read_bytes() == main
    assert (folder / "references/checklist.md").read_text() == "原始凭证\n"
    assert client.get(URL + "/revisions").json()[0]["source_kind"] == "manual_import"
    spec = client.app.openapi()["paths"][URL.replace("field-notes", "{name}") + "/content"]["patch"]
    assert "SkillContentUpdateResult" in str(spec["responses"]["200"])


@pytest.mark.parametrize(
    "fields",
    [
        {"path": "../outside.md"},
        {"path": "source.py"},
        {"path": "missing.md"},
        {"path": "references/bytes.md"},
        {"content": " \n"},
        {"description": "  "},
        {"description": "文" * 1025},
        {"path": "references/checklist.md", "description": "否"},
        {"unrecognized": True},
    ],
)
def test_edit_input_closed(client, installed, fields):
    result = patch(client, **fields)
    assert result.status_code == 422, result.text
    assert client.get(URL).json()["revision"] == 1


def test_state_and_local_hash_guards(client, installed, skill_directory):
    def protection(rev, level):
        return client.patch(
            URL + "/protection", json={"expected_revision": rev, "protection_level": level}
        )

    assert protection(1, "locked").status_code == 200
    assert patch(client, expected_revision=2).status_code == 409
    assert protection(2, "normal").status_code == 200
    assert client.post(URL + "/archive", json={"expected_revision": 3}).status_code == 200
    assert patch(client, expected_revision=4).status_code == 409
    assert client.post(URL + "/unarchive", json={"expected_revision": 4}).status_code == 200
    file = skill_directory / "field-notes/SKILL.md"
    file.write_bytes(RAW + b"local edit")
    assert patch(client, expected_revision=5).status_code == 409
    assert file.read_bytes().endswith(b"local edit")
    file.write_bytes(RAW)
    assert client.request("DELETE", URL, json={"expected_revision": 5}).status_code == 200
    assert patch(client, expected_revision=6).status_code == 404
    for name, code in [("absent", 404), ("unmanaged", 409)]:
        if name == "unmanaged":
            (skill_directory / name).mkdir()
            (skill_directory / name / "SKILL.md").write_bytes(
                RAW.replace(b"field-notes", b"unmanaged")
            )
        assert (
            client.patch(
                f"/api/skills/{name}/content", json={"expected_revision": 0, "content": "hi"}
            ).status_code
            == code
        )


def test_single_and_batched_rollback_eligibility(client, services):
    wanted = {}
    with services.sessions.begin() as s:

        def change(kind, target, action, rev, why=None, state="applied"):
            row = EvolutionChange(
                id=new_id(),
                idempotency_key=new_id(),
                target_kind=kind,
                target_id=target,
                action=action,
                applied_revision=rev,
                review_state=state,
            )
            s.add(row)
            wanted[row.id] = (not why and state in {"applied", "approved"}, why, why != "removed")

        for name, rev, protection, archived, removed in [
            ("normal", 2, "normal", False, False),
            ("locked", 2, "locked", False, False),
            ("archived", 2, "normal", True, False),
            ("gone", 3, "normal", False, True),
        ]:
            s.add(
                SkillPackageState(
                    name=name,
                    content_hash="hash",
                    revision=rev,
                    protection_level=protection,
                    archived_at=utcnow() if archived else None,
                    removed=removed,
                )
            )
        for name, action, rev, why in [
            ("normal", "patch", 2, None),
            ("normal", "patch", 1, "superseded"),
            ("archived", "archive", 2, None),
            ("archived", "patch", 2, "archived"),
            ("locked", "patch", 2, "locked"),
            ("gone", "patch", 2, "removed"),
            ("not-found", "patch", 2, "removed"),
            ("normal", "patch", None, "superseded"),
        ]:
            change("skill", name, action, rev, why)
        change("skill", "normal", "patch", 2, state="rejected")

        def memory(name, rev=1, protect="normal", status="active", sources=None):
            s.add(
                Preference(
                    id=name,
                    content="notes",
                    scope="global",
                    revision=rev,
                    protection_level=protect,
                    status=status,
                    source={"merged_from": sources} if sources else {},
                )
            )

        memory("live", 3)
        memory("locked-memory", protect="locked")
        for target, rev, why in [
            ("live", 3, None),
            ("live", 2, "superseded"),
            ("locked-memory", 1, "locked"),
            ("erased", 1, "removed"),
        ]:
            change("memory", target, "update", rev, why)
        for prefix, source_rev, why in [
            ("matched", 3, None),
            ("ahead", 4, "superseded"),
            ("missing", 0, "removed"),
        ]:
            child = prefix + "-part"
            if source_rev:
                memory(child, source_rev, status="inactive")
            memory(
                prefix, sources=[{"id": child, "withdrawn_revision": 3, "before_status": "active"}]
            )
            change("memory", prefix, "merge", 1, why)
        s.flush()
        single = {key: change_view(s.get(EvolutionChange, key)) for key in wanted}
    listing = {r["id"]: r for r in client.get("/api/evolution/changes").json()}
    for key, expected in wanted.items():
        for value in [single[key], listing[key]]:
            assert (
                value["can_rollback"],
                value["rollback_unavailable_reason"],
                value["target_available"],
            ) == expected


@pytest.mark.parametrize("point", ["old_moved", "new_moved"])
def test_inline_save_recovers_original_at_interruption(
    client, installed, services, skill_directory, monkeypatch, point
):
    from knowledgeops_agent.harness.skills.management import SkillManagement

    manager = SkillManagement(services.sessions, skill_directory)

    def fail(event):
        if point == event:
            raise OSError("simulated filesystem interruption")

    monkeypatch.setattr(manager, "_checkpoint", fail)
    with pytest.raises(OSError):
        manager.update_content("field-notes", expected_revision=1, content="不应用这份草稿")
    assert (skill_directory / "field-notes/SKILL.md").read_bytes() == RAW
    assert not list((skill_directory / ".management/journal").glob("*.json"))
    assert [r["revision"] for r in client.get(URL + "/revisions").json()] == [1]
    recovered = patch(client, content="恢复后可以正常保存", description="核对---原始记录")
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["skill"]["description"] == "核对---原始记录"
    assert recovered.json()["skill"]["revision"] == 2
