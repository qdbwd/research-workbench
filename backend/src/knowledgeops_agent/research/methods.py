"""加载部署方法，然后通过内容摘要固定本任务实际使用的版本。"""

import hashlib
import json
from typing import get_args

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.dialects.postgresql import insert

from knowledgeops_agent.app.conversations import fingerprint
from knowledgeops_agent.core.resources import bundled_resource
from knowledgeops_agent.persistence.models import ResearchMethodBundle, ResearchMethodSettings
from knowledgeops_agent.research.contracts import ResearchCapability, ResearchPhase

CAPABILITIES = get_args(ResearchCapability)
PHASES = get_args(ResearchPhase)
PHASE_LABELS = dict(zip(PHASES, ("探索澄清", "调研拆解", "验证核查", "综合交付"), strict=True))
LEGACY_METHODS = {"common", "exploration", *CAPABILITIES}
STAGE_METHODS = {"common", *PHASES}

# 只识别实际发布的 0073 内置模板，不按修订号猜测用户是否修改过。
_INITIAL_TEMPLATE_SHA256 = "f3d20bb62b1cff85f89a8a0b3f6f73d2df62c625687a84c6c7c876d8cbf4bec1"
EXPERIMENT_GUIDANCE = (
    '六要素科学实验协议\n'
    '① 仅当文献无法拍板、实测会改变决策、可量化且能用纯计算复现、前提稳定时立项。\n'
    '先用 list_runtime_profiles 确认可用环境。常规试错、消融和中间 checkpoint 禁止自动保存，仅用户明确要求或系列结束时明显最优且可复用的最终模型或数据集才调用 promote_experiment_export。每系列自动保存上限一次，其他产出默认暂存72小时。成功后告知用户资产名称、来源轮次、关键指标、体积及可在材料与来源 → 数据与模型随时删除。\n'
    '② 用 create_experiment_series 填写 design_plan 的可证伪假设、基线方案、控制变量、数据有效性和裁判检查。\n'
    '③ Baseline-First。用户锁定裁判后，第一轮先跑纯粹现状基线。\n'
    '④ 单变量对照。每轮只改一个因素，显式传 parent_experiment_id，依据榜单、ruled_out 和报错修订。\n'
    '⑤ 使用代表性样本，拒绝玩具数据。聚合成 JSONL/CSV，最多 20 文件、合计 8 MiB。留出集答案标 visibility="verifier_only"，仅裁判可读 judge_input/。\n'
    '⑥ 固定主指标方向、反向护栏与随机种子。experiment.py 读 input/manifest.json 的 seed 与 files，可读 assets/<alias>/，评测数据写 work/，支持导出的环境可写 export/；只读裁判 verifier.py 独立读取 input/、judge_input/ 与 work/，不得导入 experiment，校验结构与完整性，拒绝硬编码刷分，独立算分写 out/metrics.json。\n'
    "可用 inspect_image 查看实验产物图表、工作区图片和浏览器截屏。引用脚本用 "
    "[experiment.py（第 284–325 行）](/research/<task_id>/experiments/<attempt_id>/script#L284-L325)，"
    "裁判用 [verifier.py](/research/<task_id>/experiment-series/<series_id>/verifier#L1-L2)，"
    "面向用户的正文禁止输出内部证据 UUID。"
    "等用户锁定裁判后用 propose_experiment_run 提交本轮假设改动与脚本；"
    "未获有效有界自动迭代许可时逐轮等待人工批准，不得绕行 Shell。"
    "以 read_experiment_series 的指标榜单和 read_research_experiment 的实测指标、"
    "代码差异与 traceback 核对改进、诊断报错；未执行或待复核的结果不能当作已采纳结论。"
)

RESEARCH_DUTIES = (
    "本次消息属于已登记的研发任务。承接研发简报与当前目标，根据证据推进研究。"
    "区分用户给定的线索、读取的事实、未经验证的假设及结论。按当前阶段使用已提供的专业方法，"
    "涉及应用能力未支持的操作时说明缺口。用户授权、可用工具、固定版本和成果提交均由程序校验。"
    "默认按探索澄清、调研拆解、验证核查、综合交付四阶段自动推进。"
    "遇到目标范围歧义、多方案路线取舍或关键前提缺失时，优先调用 ask_clarification 提供清晰选项向用户确认，不要凭猜测直接锁死路线。"
    "阶段或研发简报需要更新时，单独调用 set_research_focus。随对话更新目标、议题、阶段结论和下一步，初始引子和历史修订继续可读。"
    "用户锁定阶段或固定专业方法时保持其选择，仍可更新简报正文。"
    "记录下一步后结束本轮，待回复、待审批或范围不清时先停下来。"
    "除非用户明确要求直接出终版并提交验收，否则首轮完成资料核对与研究地图初版拆解后，先向用户汇报阶段进展、未决取舍与下一步建议，不要擅自在首轮直接调用 submit_research_delivery 锁死工作区。"
    "达到约定交付要求时，单独调用 submit_research_delivery 冻结成果并停止，等待用户验收；"
    "直接传平铺字段（title、diagnosis、recommendations、limitations、source_version_ids），"
    "知识文章使用 object_link 行内引用，无需传入 source_version_ids。没有外部资料版本时可省略 source_version_ids。"
    "不要外包 delivery 嵌套对象，结论与建议保持精炼结构化，详细分析沉淀在研究地图。"
    "按需读取研究地图。把重要问题、解决标准、判断理由和已读依据用 update_research_map 更新；"
    "只有必要子问题和自身证据都满足标准才标记为已解决。"
    "应用附加状态.research 的末尾动态块包含本分支 RESEARCH_RULES.md、交接上下文 HANDOFF.md 和 map_outline。"
    "全程遵守本分支工作守则。用户要求定制守则、发起交接换班，或完成重要阶段与正式交付前，先补齐研究地图与简报遗漏，"
    "保留已排除方向和踩坑记录，顺手单独调用 update_research_docs 补充 HANDOFF.md 中的隐性上下文与建议首步，并在对话汇报接续要点。"
    "实验以 create_experiment_series 起草，只在用户锁定裁判后提出运行。固定随机种子，不改只读裁判。"
    "核对真实指标榜单、回执和 traceback 后再修订建议；普通答复结束不代表整体研发任务已经验收。"
)


class MethodBundle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)
    methods: dict[str, str]


def canonical_capabilities(capabilities):
    return [name for name in CAPABILITIES if name in capabilities]


def deployment_bundle():
    source = bundled_resource("config/research-methods.json")
    packet = MethodBundle.model_validate_json(source.read_text(encoding="utf-8")).model_dump()
    expected = LEGACY_METHODS if packet["version"] == 1 else STAGE_METHODS
    if packet["methods"].keys() != expected or any(
        not text.strip() or len(text) > 10000 for text in packet["methods"].values()
    ):
        raise ValueError("研发方法包缺少必需正文或超过单项容量。")
    return packet


def settings_view(session):
    # 0073 初始模板与历史方法包都是恢复合同。仅扩展内置默认，绝不回写数据库或覆盖用户定制。
    template = deployment_bundle()["methods"]
    defaults = {**template, "validation": template["validation"].split("\n\n六要素科学实验协议")[0] + "\n\n" + EXPERIMENT_GUIDANCE}
    row = session.get(ResearchMethodSettings, "default")
    initial = row and hashlib.sha256(json.dumps(row.methods, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    builtin = row is None or (row.revision == 1 and (row.methods == template or initial == _INITIAL_TEMPLATE_SHA256))
    return {
        "revision": row.revision if row else 1,
        "methods": defaults if builtin else row.methods,
        "defaults": defaults,
        "updated_at": row.updated_at.isoformat() if row else None,
    }


def freeze(session, custom_methods=None) -> str:
    base = settings_view(session)["methods"]
    texts = {**base, **(custom_methods or {})}
    if texts.keys() != STAGE_METHODS or any(not t.strip() or len(t) > 10000 for t in texts.values()):
        raise ValueError("阶段提示词不完整或超出容量。")
    packet = {"version": 2, "methods": texts}
    identity = fingerprint(packet)
    session.execute(insert(ResearchMethodBundle).values(id=identity, content=packet).on_conflict_do_nothing())
    return identity


def fixed_bundle(session, identity):
    bundle = session.get(ResearchMethodBundle, identity)
    if bundle is None or fingerprint(bundle.content) != identity:
        raise ValueError("固定研发方法包缺失或校验失败。")
    return bundle.content


def for_state(session, state):
    return select_texts(fixed_bundle(session, state["method_bundle_ref"]), state)


def select_texts(packet, state):
    if packet["version"] >= 2:
        return {key: packet["methods"][key] for key in ("common", state["phase"])}
    active = state["active_capabilities"]
    if any(capability not in CAPABILITIES for capability in active):
        raise ValueError("研究修订包含未知能力。")
    selected = ["common"]
    if state["phase"] == "exploration" or not active:
        selected.append("exploration")
    selected.extend(capability for capability in CAPABILITIES if capability in active)
    return {key: packet["methods"][key] for key in selected}
