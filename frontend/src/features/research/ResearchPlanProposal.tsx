import { useState } from 'react';
import { ChevronDown, FileText, Play } from 'lucide-react';
import { send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Markdown } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import type { ThreadQuestion } from '../chat/thread/threadStore';
import { researchCapabilities } from './api';
import { executionSettingsUrl, useScopedCommand, type Pilot, type Settings } from './autopilotApi';
import { defaults, PlanPreferences, profileNames, type Prefs } from './PlanPreferences';

export function ResearchPlanInlineCard({ question: q }: { question: ThreadQuestion }) {
  const [full, expand] = useState(false);
  const p = q.request,
    required = p.required_nodes ?? [],
    optional = p.optional_nodes ?? [];
  const title = p.is_revision ? '计划变更提案' : '研究计划提案';
  return (
    <section
      data-research-controls
      aria-label={title}
      className="mx-auto grid w-full max-w-[74ch] min-w-0 gap-3 rounded-2xl border border-[#cde0d8] bg-white p-[13px] text-[13px] leading-relaxed [overflow-wrap:anywhere] md:px-[18px] md:py-4"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-base font-semibold">{title}</h2>
          <StatusPill tone="success">{p.is_revision ? '变更待批' : '批准前只读'}</StatusPill>
        </div>
        <Button compact variant="secondary" aria-expanded={full} onClick={() => expand(!full)}>
          <FileText size={14} />
          {full ? '收起' : '查看'} PLAN.md 全文
        </Button>
      </header>
      {p.is_revision && p.revision_reason && <p className="m-0">变更理由：{p.revision_reason}</p>}
      {full && (
        <div className="rounded-xl border border-line bg-canvas p-3.5 [&_.markdown]:text-[13px]">
          <Markdown text={p.plan_md ?? ''} />
        </div>
      )}
      <div>
        <strong className="text-brand">1. 目标与不做边界</strong>
        <dl className="m-0 mt-1 grid gap-1">
          {[
            ['核心目标', p.goal],
            ['范围与排除', p.scope],
            ['硬约束', p.constraints],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="inline font-semibold">{k}：</dt>
              <dd className="m-0 inline whitespace-pre-wrap">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="border-t border-line pt-2">
        <strong className="text-brand">2. 可核验验收标准</strong>
        <p className="m-0 mt-1 whitespace-pre-wrap">{p.acceptance_criteria}</p>
      </div>
      <div className="border-t border-line pt-2">
        <strong className="text-brand">3. 研究地图必答议题清单</strong>
        <span className="ml-2 text-xs text-muted tabular-nums">
          {required.length} 项必答 · {optional.length} 项可选支线
        </span>
        <ol className="m-0 mt-2 grid list-none gap-1.5 p-0">
          {[...required, ...optional].map((node, i) => (
            <li
              key={i}
              className={
                'rounded-[10px] border border-line p-2 text-xs ' +
                (node.parent_index != null ? 'ml-4 bg-white' : 'bg-canvas')
              }
            >
              <strong>
                {node.parent_index != null ? '↳ ' : ''}
                {i < required.length ? i + 1 + '. ' : '可选支线 · '}
                {node.question}
              </strong>
              <div className="mt-0.5 text-control">解决标准：{node.criteria}</div>
            </li>
          ))}
        </ol>
      </div>
      <div className="border-t border-line pt-2">
        <strong className="text-brand">4. 预计能力与需你拍板的环节</strong>
        <p className="m-0 mt-1">
          预计动用能力：
          {p.expected_capabilities
            ?.map(
              (k) =>
                researchCapabilities[k as keyof typeof researchCapabilities] ??
                (/^[a-z_]+$/.test(k) ? '专项研究' : k),
            )
            .join('、') || '未指定'}
        </p>
        <p className="m-0">必请你拍板：{p.human_redlines?.join('；') || '未另列环节'}</p>
      </div>
    </section>
  );
}
export function ResearchPlanApproveBar({
  question: q,
  view,
  readOnly,
  accepted,
  refresh,
}: {
  question: ThreadQuestion;
  view: Pilot | null;
  readOnly: boolean;
  accepted: () => void;
  refresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false),
    [edited, edit] = useState<Prefs | null>(null);
  const { data } = useResource<Settings>(view?.feature_enabled ? executionSettingsUrl : null);
  const initial = data?.checkpoint_profile
    ? {
        checkpoint_profile: data.checkpoint_profile,
        auto_external_coding: data.default_auto_external_coding,
        external_agent: data.default_external_agent,
      }
    : defaults;
  const pref = edited ?? initial;
  const cmd = useScopedCommand(q.id + ':' + q.revision),
    enabled = view?.feature_enabled === true;
  function answer(choice: 'approve_autopilot' | 'approve_step' | 'skip_plan') {
    if (readOnly || cmd.busy || (choice === 'approve_autopilot' && !enabled)) return;
    const body = {
      choice,
      expected_revision: q.revision,
      feedback: '',
      ...(choice === 'approve_autopilot' && edited ? edited : {}),
    };
    void cmd.execute(
      body,
      (operation_id, sig) =>
        send(
          '/api/runs/' +
            encodeURIComponent(q.root_id ?? q.run_id) +
            '/questions/' +
            encodeURIComponent(q.id) +
            '/answer',
          { ...body, operation_id },
          'POST',
          sig,
        ),
      accepted,
      () => {
        refresh();
      },
    );
  }
  return (
    <section
      data-research-controls
      aria-label="研究计划批准操作"
      className="mb-1.5 grid min-w-0 gap-2 rounded-[14px] border border-[#cde0d8] bg-white px-3 py-2 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <StatusPill tone="success">
            {q.request.is_revision ? '计划变更待批准' : '研究计划待批准'}
          </StatusPill>
          {enabled && (
            <Button
              compact
              variant="secondary"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              推进偏好：{profileNames[pref.checkpoint_profile]} · 外部编程
              {pref.auto_external_coding ? '开' : '关'} <ChevronDown size={13} />
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            variant="secondary"
            compact
            disabled={readOnly || cmd.busy}
            onClick={() => answer('skip_plan')}
          >
            {q.request.is_revision ? '保留原计划' : '跳过计划'}
          </Button>
          <Button
            variant={enabled ? 'secondary' : 'primary'}
            compact
            disabled={readOnly || cmd.busy}
            onClick={() => answer('approve_step')}
          >
            批准，逐轮协作
          </Button>
          {enabled && (
            <Button
              compact
              disabled={readOnly || cmd.busy}
              onClick={() => answer('approve_autopilot')}
            >
              <Play size={13} />
              批准并开启持续推进
            </Button>
          )}
        </div>
      </div>
      {view?.feature_enabled === false && <small>持续推进已停用，批准后将进入逐轮协作。</small>}
      {!view && <small>正在核对持续推进设置。你仍可选择逐轮协作。</small>}
      {readOnly && <small>当前会话只读，请在活跃对话中处理计划。</small>}
      {enabled && expanded && (
        <PlanPreferences value={pref} change={edit} disabled={cmd.busy || readOnly} />
      )}
      <ErrorBox message={cmd.error} />
    </section>
  );
}
