"""推进配置。未初始化的临时库使用与迁移相同的默认值。"""

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.app.runs.control import lock_control
from knowledgeops_agent.persistence.models import ResearchExecutionSettings as Settings
from knowledgeops_agent.persistence.models import utcnow
from knowledgeops_agent.research.service import ResearchConflict, _read_receipt, _save_receipt

CHECKPOINTS = {"standard": 200, "extended": 500, "off": None}
HARD_SESSION_MODEL_STEPS = 1000


def settings(s):
    row = s.get(Settings, "default")
    return row or Settings(
        id="default",
        revision=1,
        checkpoint_profile="standard",
        max_eval_rejections=2,
        default_auto_external_coding=False,
        default_external_agent="codex",
        verifier_precheck_enabled=True,
        updated_at=utcnow(),
    )


def access(sessions, body=None):
    with sessions.begin() as s:
        if body:
            lock_control(s)
            key = "research:settings:" + fingerprint(body.operation_id)
            digest = fingerprint(body.model_dump())
            if prior := _read_receipt(s, key, digest):
                return prior
        row = settings(s)
        if body:
            if row.revision != body.expected_revision:
                raise ResearchConflict("revision_conflict", "设置已变化，请刷新。")
            for k, v in body.model_dump(
                exclude_none=True, exclude={"expected_revision", "operation_id"}
            ).items():
                setattr(row, k, v)
            row.updated_at = utcnow()
            row.revision += 1
            s.add(row)
        result = {
            k: getattr(row, k)
            for k in (
                "revision",
                "checkpoint_profile",
                "max_eval_rejections",
                "default_auto_external_coding",
                "default_external_agent",
                "verifier_precheck_enabled",
            )
        }
        result.update(
            updated_at=row.updated_at.isoformat(),
            checkpoint_steps_map=CHECKPOINTS,
            hard_step_cap=HARD_SESSION_MODEL_STEPS,
        )
        if body:
            return _save_receipt(s, key, digest, result)
        return result
