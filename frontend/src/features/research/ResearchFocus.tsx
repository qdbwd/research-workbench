import { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { ApiError, messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi, researchPhases } from './api';
import type { ResearchPhase, ResearchTask } from './api';

const descriptions: Record<ResearchPhase, string> = {
  exploration: '对齐目标、硬约束与验收标准',
  investigation: '拆子议题、先宽后深、并行派工',
  validation: '交叉核对正反证据、边界与实验',
  synthesis: '查漏补缺、结构化结论与固定交付',
};
const stageNumbers = ['①', '②', '③', '④'];
const promptInfo: Record<ResearchPhase, { meta: string; summary: string }> = {
  exploration: {
    meta: '约 690 字 · 借鉴 open_deep_research clarify_with_user & write_research_brief',
    summary: '帮用户从模糊诉求重建真实目标、硬约束与验收标准；先查已有材料再提问（最多聚焦决定方向的 1–3 个问题）；简报成型且建好初始问题骨架后自动推进至调研拆解。',
  },
  investigation: {
    meta: '约 810 字 · 借鉴 Anthropic Multi-Agent Effort Scaling / 委派纪律 + open_deep_research + deep-research',
    summary: '将主目标拆为正交子议题写入研究地图；按复杂度执行 Effort Scaling 与精准子智能体并行委派；坚持先宽后深、一手原文优先，每获关键事实立即沉淀固定证据。',
  },
  validation: {
    meta: '约 760 字 · 借鉴 Anthropic 核查原则 + DeerFlow Phase 3 + 本仓不可读片段与实验规范',
    summary: '中立客观地对核心结论做交叉核对与边界检验（既可证实也可证伪）；主动排查反例、版本前提与代价风险；区分「不可读片段」与「原文未提及」；必要时发起最小可判别实验。',
  },
  synthesis: {
    meta: '约 700 字 · 借鉴 open_deep_research final_report_generation + DeerFlow Phase 4 交付清单',
    summary: '交付前逐项对账研究地图必答议题与证据覆盖度；输出面向决策的精炼结构化 Markdown 成果；严禁在综合期新增未查证事实；精准核对 evidence_ids 与 source_version_ids 后交卷。',
  },
};


export function ResearchFocus({ task, initialPhase, onClose, onSaved, onRefresh }: {
  task: ResearchTask;
  initialPhase?: ResearchPhase;
  onClose: () => void;
  onSaved: (task: ResearchTask) => void;
  onRefresh: () => void;
}) {
  const formId = useId();
  const promptId = useId();
  const current = task.head.state;
  const [phase, setPhase] = useState(initialPhase ?? current.phase);
  const [pinned, setPinned] = useState(current.phase_pinned ?? false);
  const [instructions, setInstructions] = useState(current.custom_instructions ?? '');
  const [skills, setSkills] = useState(current.skill_names ?? []);
  const [expanded, setExpanded] = useState(false);
  const [help, setHelp] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  const methods = task.workbench?.stage_prompts;
  const text = methods?.[phase];
  const available = task.workbench?.available_skills ?? [];
  const availableNames = new Set(available.map(({ name }) => name));

  async function save() {
    if (busy || stale) return;
    const body = {
      phase, pinned, custom_instructions: instructions.trim(),
      skill_names: skills.filter((name) => availableNames.has(name)),
      ...(methods?.version === 1 && current.active_capabilities?.length
        ? { capabilities: current.active_capabilities } : {}),
      expected_revision_id: task.head.id,
      expected_control_version: task.control_version,
    };
    const signature = JSON.stringify(body);
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      onSaved(await send<ResearchTask>(researchApi(task.id) + '/focus', {
        ...body, operation_id: attempt.current.id,
      }));
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && failure.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="阶段纠偏与任务偏好" size="wide" onClose={onClose} busy={busy}
      headerActions={<Button className="button-secondary button-compact rounded-full" aria-label="阶段与方法说明"
        aria-expanded={help} onClick={() => setHelp(!help)}>机制说明 ?</Button>}
      footer={<>
        <Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>取消</Button>
        {stale
          ? <Button type="button" className="button-secondary" onClick={onRefresh}>核对最新版本</Button>
          : <Button type="submit" form={formId} disabled={busy}>{busy ? '正在保存…' : '保存设置'}</Button>}
      </>}>
      {help && <p className="mb-4 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3.5 text-xs text-control">
        <strong>职责分层</strong> · 助手默认按证据进度自动推进四个阶段。锁定后由你决定何时切换。领域研究方法在「智能体设置 → 技能管理」维护。
      </p>}
      <form id={formId} className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <section className="grid gap-2.5" aria-label="研发阶段控制">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px]">1. 研发阶段控制</strong>
            <div className="flex flex-wrap gap-1 rounded-lg border border-line bg-canvas p-0.5" role="group" aria-label="阶段模式">
              <Button type="button" className={pinned ? 'button-secondary button-compact' : 'button-compact'} disabled={busy}
                aria-pressed={!pinned} onClick={() => setPinned(false)}>由助手自动推进（默认）</Button>
              <Button type="button" className={pinned ? 'button-compact' : 'button-secondary button-compact'} disabled={busy}
                aria-pressed={pinned} onClick={() => setPinned(true)}>手动指定并锁定阶段</Button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            {(Object.keys(researchPhases) as ResearchPhase[]).map((key, index) =>
              <button key={key} type="button" disabled={busy} aria-pressed={phase === key}
                className={`cursor-pointer rounded-xl border p-3 text-left ${phase === key ? 'border-brand bg-[#eef5f2] text-brand ring-1 ring-brand' : 'border-line bg-white hover:border-brand'}`}
                onClick={() => setPhase(key)}>
                <span className="block text-[13px] font-semibold">{stageNumbers[index]} {researchPhases[key]}</span>
                <span className="mt-0.5 block text-[11.5px] text-control">{descriptions[key]}</span>
              </button>
            )}
          </div>
          <div className="grid gap-2 rounded-xl border border-line bg-canvas p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-0.5 text-xs font-semibold text-brand">
                当前阶段内核 · {researchPhases[phase]}
              </span>
              <Button type="button" className="button-secondary button-compact text-xs" aria-expanded={expanded} aria-controls={promptId}
                onClick={() => setExpanded(!expanded)}>
                {expanded ? '收起完整提示词' : '展开完整提示词'} <ChevronDown size={13} aria-hidden="true" className={expanded ? 'rotate-180' : ''} />
              </Button>
            </div>
            {methods?.version !== 1 && <>
              <span className="text-[11.5px] text-muted">{promptInfo[phase].meta}</span>
              <p className="m-0 text-xs text-control">{promptInfo[phase].summary}</p>
            </>}
            {expanded && <pre id={promptId} className="scrollbar-subtle m-0 max-h-72 overflow-y-auto rounded-lg border border-line bg-white p-3.5 font-sans text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
              {methods?.version === 1 ? [methods.common, text].filter(Boolean).join('\n\n') : text || '正在读取已固定的阶段提示词。'}
            </pre>}
          </div>
        </section>
        <section className="grid gap-2 border-t border-line pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={formId + '-instructions'} className="m-0 text-[13px] font-semibold">2. 本任务补充指令（可选）</label>
            <Link to="/skills" className="button button-secondary button-compact text-xs">前往管理全部技能 <ArrowUpRight size={12} /></Link>
          </div>
          <textarea id={formId + '-instructions'} rows={3} maxLength={2000} value={instructions} disabled={busy}
            placeholder="只写本次任务的特殊约束或侧重，例如：优先核对生产压测原始数据。"
            onChange={(event) => setInstructions(event.target.value)} />
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="可选技能">
            {available.map(({ name, description }) => {
              const chosen = skills.includes(name);
              return <Button key={name} type="button" title={description} aria-pressed={chosen}
                disabled={busy || (!chosen && skills.filter((item) => availableNames.has(item)).length >= 5)}
                className={`button-secondary button-compact rounded-full text-xs ${chosen ? 'border-brand bg-[#eef5f2] text-brand' : ''}`}
                onClick={() => setSkills(chosen ? skills.filter((item) => item !== name) : [...skills, name])}>
                {chosen ? '✓' : '+'} @{name}
              </Button>;
            })}
            {available.length === 0 && <span className="text-xs text-muted">暂无已启用的受管技能</span>}
          </div>
        </section>
        <ErrorBox message={error} />
      </form>
    </Dialog>
  );
}
