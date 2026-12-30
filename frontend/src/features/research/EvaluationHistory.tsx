import { formatDateTime } from '../../shared/utils/datetime';
import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { useResource } from '../../shared/api/api';
import { evalPath, useAutopilotUpdates, type Evaluation } from './autopilotApi';
const results = {
  passed: { tone: 'success', label: '通过' },
  rejected: { tone: 'danger', label: '打回补证' },
  running: { tone: 'neutral', label: '核对中' },
  interrupted: { tone: 'warning', label: '已中断' },
} as const;
const passedStyle = 'border-l-2 border-brand bg-canvas/60 pl-2.5 py-1.5 rounded-r-lg';
const missingStyle = 'border-l-2 border-danger bg-[#fdf2f2]/60 pl-2.5 py-1.5 rounded-r-lg';
function dict(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function Row({ v, checks }: { v: Evaluation; checks: boolean }) {
  const result = Object.hasOwn(results, v.status)
    ? results[v.status as keyof typeof results]
    : results.interrupted;
  const verdict = dict(v.verdict_json),
    items = Array.isArray(verdict.criteria_checks) ? verdict.criteria_checks.map(dict) : [];
  const missed = Array.isArray(verdict.missing_items)
    ? verdict.missing_items.filter((k): k is string => typeof k === 'string')
    : [];
  return (
    <div className="grid min-w-0 gap-1.5 border-t border-line pt-2.5 text-xs [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <strong>
            第 {v.round_no} 轮评审 · PLAN.md v{v.plan_version}
          </strong>
          <StatusPill tone={result.tone}>{result.label}</StatusPill>
        </div>
        {v.evaluator_run_id && (
          <Link to={'/runs/' + encodeURIComponent(v.evaluator_run_id)}>查看查证记录 ↗</Link>
        )}
      </div>
      {typeof verdict.summary === 'string' && <p className="m-0">{verdict.summary}</p>}
      {v.created_at && <time className="text-xs text-muted tabular-nums" dateTime={v.created_at}>{formatDateTime(v.created_at)}</time>}
      {checks && (
        <>
          {items.map((c, i) => (
            <div key={i} className={c.passed === true ? passedStyle : missingStyle}>
              <strong>
                {typeof c.criterion === 'string' ? c.criterion : '核验项目'} ·{' '}
                {c.passed === true ? (
                  <span className="text-brand">通过</span>
                ) : (
                  <span className="text-danger">待补证</span>
                )}
              </strong>
              {typeof c.evidence === 'string' && <div>核验依据：{c.evidence}</div>}
            </div>
          ))}
          {missed.map((m, i) => (
            <div key={i} className={missingStyle}>
              <strong className="text-danger">缺口</strong>：{m}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
export function EvaluationHistory({
  task,
  branch,
  delivery,
  empty,
  unboundAfter,
}: {
  task: string;
  branch: string;
  delivery?: string;
  empty?: boolean;
  unboundAfter?: string;
}) {
  const [n, bump] = useState(0),
    refresh = useCallback(() => bump((x) => x + 1), []);
  useAutopilotUpdates(task, branch, refresh);
  const { data, error } = useResource<Evaluation[]>(evalPath(task, branch), n);
  const linked = useResource<Evaluation[]>(
    delivery ? evalPath(task, branch) + '&' + new URLSearchParams({ delivery_id: delivery }) : null,
    n,
  );
  const [expanded, expand] = useState(false),
    [history, setHistory] = useState(false);
  const records = Array.isArray(data)
      ? [...data].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
      : [],
    matching = delivery
      ? Array.isArray(linked.data)
        ? linked.data.filter((r) => r.delivery_id === delivery)
        : records.filter((r) => r.delivery_id === delivery)
      : unboundAfter !== undefined
        ? records.filter((r) => !r.delivery_id && r.created_at > unboundAfter)
        : records;
  const latest = matching[0];
  const priorDelivery =
    delivery && latest
      ? records.find(
          (r) => r.delivery_id && r.delivery_id !== delivery && r.created_at < latest.created_at,
        )
      : undefined;
  const back =
    delivery && latest
      ? records.filter(
          (r) =>
            r.id !== latest.id &&
            r.status === 'rejected' &&
            !r.delivery_id &&
            (!priorDelivery || r.created_at > priorDelivery.created_at) &&
            r.created_at <= latest.created_at,
        )
      : matching.slice(1);
  if (error || linked.error)
    return (
      <div>
        <ErrorBox message={'独立评审记录未能读取：' + (linked.error || error)} />
        <Button compact variant="secondary" onClick={refresh}>
          重试读取评审
        </Button>
      </div>
    );
  if (!latest)
    return empty ? (
      <p className="rounded-xl border border-dashed border-line bg-canvas p-5 text-sm text-muted">
        等待阶段研发成果提交
      </p>
    ) : null;
  const standalone = empty || unboundAfter !== undefined;
  const label = standalone ? '本分支独立验收评审历史' : '独立验收评审核验摘要';
  return (
    <section
      data-research-controls
      aria-label={label}
      className="grid min-w-0 gap-2.5 rounded-xl border border-line bg-white p-3.5"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold">{label}</h3>
        {!standalone && (
          <Button
            compact
            variant="secondary"
            aria-expanded={expanded}
            onClick={() => expand(!expanded)}
          >
            {expanded ? '收起逐条核验' : '展开逐条核验'}
          </Button>
        )}
      </header>
      <Row v={latest} checks={!!standalone || expanded} />
      {!!back.length && (standalone || expanded) && (
        <>
          <Button
            compact
            variant="secondary"
            aria-expanded={history}
            onClick={() => setHistory(!history)}
          >
            {history ? '收起' : '查看'}历史打回记录（{back.length} 轮）
          </Button>
          {history && back.map((v) => <Row key={v.id} v={v} checks />)}
        </>
      )}
    </section>
  );
}
