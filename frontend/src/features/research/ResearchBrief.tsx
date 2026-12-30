import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { returnLinkState } from '../../shared/ui/Workbench';
import type { ResearchRevision } from './api';

export const briefFields = [
  { name: 'goal', label: '研发目标', max: 2000 },
  { name: 'scope', label: '研究范围', max: 4000 },
  { name: 'constraints', label: '约束条件', max: 4000 },
  { name: 'acceptance_criteria', label: '验收标准', max: 4000 },
  { name: 'key_decisions', label: '关键决策', max: 4000 },
  { name: 'blockers', label: '当前阻塞', max: 4000 },
  { name: 'next_action', label: '下一步', max: 4000 },
  { name: 'dead_ends', label: '已排除方向 / 踩坑记录', max: 4000 },
] as const;

export type Brief = Record<Exclude<(typeof briefFields)[number]['name'], 'dead_ends'>, string> & { dead_ends?: string };

export const sampleBrief: Brief = {
  goal: '比较内部文档检索方案',
  scope: '用现有技术文档和人工标注问题核对召回结果。',
  constraints: '沿用现有 PostgreSQL，离线运行评测。',
  acceptance_criteria: '比较现有关键词检索与候选方案，记录每条漏检的原因。',
  key_decisions: '先建立可复现的关键词检索基线。',
  blockers: '',
  next_action: '整理包含缩写、别名和跨段引用的十个查询。',
};

const briefRow = 'grid min-w-0 gap-1 md:grid-cols-[8rem_minmax(0,1fr)]';
const briefValue = 'm-0 whitespace-pre-wrap text-[13px] leading-relaxed text-ink [overflow-wrap:anywhere]';

export function ResearchBrief({
  brief, title, materials, initialGoal, phase, topic, onOpenTopic, onAutoDraft,
  autoDraftBusy = false, autoDraftNotice, autoDraftChat,
  autopilotBlocked = false, autopilotBlockedCount = 0,
}: {
  brief: Brief;
  title?: string;
  materials?: ResearchRevision['state']['material_refs'];
  initialGoal?: string;
  phase?: string;
  topic?: { id: string; question: string } | null;
  onOpenTopic?: (id: string) => void;
  onAutoDraft?: () => void;
  autoDraftBusy?: boolean;
  autoDraftNotice?: string;
  autoDraftChat?: string | null;
  autopilotBlocked?: boolean;
  autopilotBlockedCount?: number;
}) {
  const location = useLocation();
  const [initial, showInitial] = useState(false);
  const [boundaries, showBoundaries] = useState(false);
  const returnToWorkbench = returnLinkState(location, '返回研发工作台');
  const topicLabel = [phase, topic?.question].filter(Boolean).join(' · ');
  return <section aria-label={title || '实时研发态势看板'} className="flex min-w-0 flex-col gap-3.5 rounded-[14px] border border-line bg-white p-4">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#f1f3f5] pb-2.5">
      {title ? <h2 className="m-0 text-sm font-semibold text-ink">{title}</h2>
        : <span className="text-xs text-muted">实时研发态势看板 · 随对话更新并保留修订</span>}
      <div className="flex flex-wrap items-center gap-1.5">
        {onAutoDraft && briefFields.slice(1).some(({ name }) => !brief[name]?.trim()) && <Button type="button" variant="secondary" compact disabled={autoDraftBusy} onClick={onAutoDraft}>
          <Sparkles size={13} />{autoDraftBusy ? '助手正在补全…' : '让助手补全空白项'}
        </Button>}
        {initialGoal && <Button type="button" variant="secondary" compact aria-expanded={initial}
          onClick={() => showInitial(!initial)}>{initial ? '隐藏' : '查看'} #1 初始引子</Button>}
      </div>
    </div>
    {initial && <div className="rounded-[10px] border border-dashed border-[#cde0d8] bg-[#eef5f2] px-3 py-2.5 text-[12.5px] text-control [overflow-wrap:anywhere]">
      <strong className="text-brand">#1 初始启动引子</strong> {initialGoal}
    </div>}
    {autoDraftNotice && <p role="status" className="m-0 rounded-xl bg-[#eef5f2] px-3.5 py-2.5 text-xs text-brand">{autoDraftNotice}</p>}
    {autoDraftBusy && <div role="progressbar" aria-label="助手正在补全空白项" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#eef5f2] p-3 text-xs text-brand">
      <span>助手正在读取材料并补全空白项…</span>
      {autoDraftChat && <Link className="button button-secondary button-compact text-xs" to={autoDraftChat}>查看对话实时过程 ↗</Link>}
    </div>}
    <dl className="m-0 grid gap-3">
      <div className={briefRow}><dt className="text-xs font-semibold text-muted">研究目标</dt><dd className={briefValue}>{brief.goal || '待填写'}</dd></div>
      <div className={briefRow}><dt className="text-xs font-semibold text-muted">当前焦点</dt><dd className={briefValue}>
        {topic && onOpenTopic ? <Button type="button" variant="secondary" compact
          className="max-w-full rounded-full border-[#cde0d8] bg-[#eef5f2] text-brand"
          title={topicLabel} onClick={() => onOpenTopic(topic.id)}><span className="truncate">{topicLabel}</span></Button>
          : topicLabel || '暂无议题'}
      </dd></div>
      <div className={briefRow}><dt className="text-xs font-semibold text-muted">阶段结论与决策</dt>
        <dd className={briefValue}>{brief.key_decisions || <span className="text-muted">待沉淀</span>}</dd></div>
      <div className={briefRow}><dt className="text-xs font-semibold text-muted">下一步</dt><dd className={briefValue}>
        {brief.next_action || <span className="text-muted">待明确</span>}
        {brief.blockers ? <div className="mt-2 flex flex-wrap items-start gap-2 rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] px-3 py-2">
          <span className="rounded-full border border-[#eed7ab] px-2 py-0.5 text-[11px] font-medium text-[#8a5a18]">待核实缺口 / 阻塞</span>
          <p className="m-0 min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">{brief.blockers}</p>
        </div>
          : autopilotBlocked || autopilotBlockedCount > 0
            ? <div className="mt-2 rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] px-3 py-2 text-[#8a5a18]">
                {autopilotBlockedCount > 0
                  ? `推进受阻 · 有 ${autopilotBlockedCount} 项待你拍板（请返回对话末尾汇总卡处理）`
                  : '推进受阻 · 已无待拍板项（请返回对话末尾继续推进）'}
              </div>
            : <span className="ml-2 text-xs text-muted">（当前无阻塞）</span>}
      </dd></div>
    </dl>
    <div className="border-t border-[#f1f3f5] pt-2.5">
      <Button type="button" className="button-quiet" compact aria-expanded={boundaries} onClick={() => showBoundaries(!boundaries)}>
        范围、约束与验收口径 / 已排除方向（4 项）{boundaries ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </Button>
      {boundaries && <dl className="mt-2.5 mb-0 grid gap-3 rounded-[10px] border border-line bg-canvas p-3">
        {briefFields.slice(1, 4).map(({ name, label }) => <div key={name} className={briefRow}>
          <dt className="text-xs font-semibold text-muted">{label}</dt><dd className={briefValue}>{brief[name] || '待填写'}</dd>
        </div>)}
        <div className={briefRow}>
          <dt className="text-xs font-semibold text-[#80551d]">已排除方向 / 踩坑记录</dt>
          <dd className={briefValue + ' rounded-lg border border-[#eed7ab] bg-[#fef8ec] px-2.5 py-1.5'}>{brief.dead_ends || '暂无记录'}</dd>
        </div>
      </dl>}
    </div>
    {Boolean(materials?.length) && <section className="border-t border-line pt-3">
      <h3 className="m-0 text-xs font-semibold text-muted">启动时关联的材料（{materials?.length}）</h3>
      <div className="mt-2 flex flex-wrap gap-2">{materials?.map((item) => <Link key={item.source_version_id}
        to={`/sources/${encodeURIComponent(item.source_id)}?version=${encodeURIComponent(item.source_version_id)}`}
        state={returnToWorkbench} className="button button-secondary button-compact rounded-full text-xs">{item.title}</Link>)}</div>
    </section>}
  </section>;
}
