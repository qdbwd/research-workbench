"""受管且启用的技能只提供给研发背景作方法参考。"""

from sqlalchemy import select

from knowledgeops_agent.core.resources import managed_resource_root, resource_path
from knowledgeops_agent.harness.skills.packages import focused_entries
from knowledgeops_agent.harness.tools.policy import read_policy
from knowledgeops_agent.persistence.models import SkillPackageState


def available(session, *, names=None, include_excerpt=False):
    query = select(SkillPackageState.name).where(
        SkillPackageState.removed.is_(False), SkillPackageState.archived_at.is_(None),
    )
    if names is not None:
        if not names:
            return []
        query = query.where(SkillPackageState.name.in_(names))
    enabled = set(session.scalars(query))
    if not enabled:
        return []
    policy = read_policy(session).get("skill_enabled", {})
    enabled = {name for name in enabled if policy.get(name, True)}
    if not enabled:
        return []
    root = resource_path("SKILLS_DIRECTORY", managed_resource_root("skills"))
    fields = ("name", "description", "instructions_excerpt") if include_excerpt else ("name", "description")
    return [
        {key: entry[key] for key in fields}
        for entry in focused_entries(root, enabled, include_excerpt=include_excerpt)
    ]
