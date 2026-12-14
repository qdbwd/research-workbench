"""仅冻结实验依赖的研究前提，不把整条分支的修订号当作有效性条件。"""

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.research.service import ResearchConflict

# unknown 等待人工核对，但执行已不在途；待审批阶段则由批准入口重验前提。
PREMISE_LOCK_STATES = ("approved", "dispatched", "running", "cancel_requested")


def premise_chain(nodes, target_node_id):
    """返回根到目标的有序前提；缺失、断链或成环均不可当作正常的短链。"""
    if not isinstance(nodes, dict):
        nodes = {node["id"]: node for node in nodes}
    path, visited = [], set()
    current = target_node_id
    while True:
        node = nodes.get(current)
        if not node or node.get("id") != current or current in visited:
            raise ResearchConflict("experiment_premise_changed", "实验目标节点已删除或祖先链无效。")
        visited.add(current)
        parent = node.get("parent_id")
        path.append((current, parent, node["question"], node.get("criteria", "")))
        if parent is None:
            return path[::-1]
        current = parent


def compute_ancestor_digest(nodes, target_node_id) -> str:
    return fingerprint(premise_chain(nodes, target_node_id))


def compute_brief_digest(state) -> str:
    """全局目标和约束漂移时转人工复核，交接文档或下一步不影响判定。"""
    brief = state.get("brief", {})
    return fingerprint([brief.get("goal", ""), brief.get("constraints", "")])
