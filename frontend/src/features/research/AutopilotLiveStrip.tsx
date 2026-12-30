import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import { api } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { companionTab, type PreviewTabSpec } from '../chat/preview/spec';
import { researchApi, researchPath, type ResearchTask } from './api';
import {
  activeStatus,
  controlAutopilot,
  pausedStatus,
  publishResult,
  resolveAutopilotDecision,
  statusLabels,
  useScopedCommand,
  type Decision,
  type Pilot,
  type Resolution,
  type Session,
} from './autopilotApi';
type Props = {
  task: ResearchTask;
  branch: string;
  view: Pilot;
  readOnly: boolean;
  refresh: () => void;
  open: (s: PreviewTabSpec) => void;
};
const external: Record<string, string> = {
  download: '定位下载审批',
  lock_verifier: '审阅评测裁判',
  coding: '查看外部编码',
  experiment_unknown: '核对实验轮次',
};
function path(t: string, b: string, tab: string, q: Record<string, string> = {}) {
  return researchPath(t) + '?' + new URLSearchParams({ tab, branch: b, ...q });
}
function Ledger({ s, task, branch }: { s: Session; task: string; branch: string }) {
  const [show, set] = useState(false);
  if (!s.async_ledger.length) return null;
  return (
    <div className="border-t border-line pt-2 text-xs">
      <Button compact variant="secondary" aria-expanded={show} onClick={() => set(!show)}>
        查看待审草稿与实验产出（{s.async_ledger.length}）<ChevronDown size={13} />
      </Button>
      {show && (
        <ul className="m-0 mt-2 grid gap-2 pl-4">
          {s.async_ledger.map((v) => (
            <li key={v.kind + v.ref_id}>
              {v.title} ·{' '}
              {v.kind === 'knowledge_draft' ? (
                <Link to={'/knowledge/reviews/' + encodeURIComponent(v.ref_id)}>去审阅草稿 ↗</Link>
              ) : (
                <Link to={path(task, branch, 'experiments', { attempt: v.ref_id })}>
                  查看实验产出（保留 72 小时）↗
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
export function AutopilotNotice({ task, view, branch, open }: Props) {
  const [show, set] = useState(false);
  const s = view.active_session;
  if (!s || !activeStatus(s.status)) return null;
  function go(tab: string, q: Record<string, string> = {}) {
    open(companionTab('research', path(task.id, branch, tab, q), '研发工作台 · ' + task.title));
  }
  return (
    <div className="min-w-0 rounded-xl border border-line bg-canvas px-3 py-1.5 text-xs [overflow-wrap:anywhere]">
      {s.status === 'waiting_async' ? (
        <>
          等待实验与编码结果，完成后会自动继续。{' '}
          <Button
            compact
            variant="secondary"
            onClick={() =>
              go(
                'experiments',
                s.waiting_async_refs[0]?.series_id
                  ? { series: s.waiting_async_refs[0].series_id }
                  : {},
              )
            }
          >
            查看实验进展
          </Button>
        </>
      ) : s.status === 'evaluating' ? (
        <>
          独立验收正在核对计划与证据。{' '}
          <Button compact variant="secondary" onClick={() => go('deliveries')}>
            查看评审进展
          </Button>
        </>
      ) : (
        <>
          持续推进中
          {s.async_ledger.length || s.pending_decisions.length ? ' · 已有待审或暂缓事项' : ''}{' '}
          <Button compact variant="secondary" aria-expanded={show} onClick={() => set(!show)}>
            {show ? '收起明细' : '查看待审草稿与暂缓项'}
          </Button>
        </>
      )}
      {show && (
        <div>
          {s.pending_decisions.map((d) => (
            <p key={d.id} className="my-1">
              待拍板：{d.title}
            </p>
          ))}
          {!s.pending_decisions.length && !s.async_ledger.length && '暂无待审或暂缓事项。'}
          <Ledger s={s} task={task.id} branch={branch} />
        </div>
      )}
    </div>
  );
}
type PauseProps = Props & { cmd: ReturnType<typeof useScopedCommand> };

function choice(selected: boolean) {
  return (
    'flex w-full min-w-0 items-start gap-2 rounded-[9px] border px-2.5 py-[7px] text-left text-[12.5px] [overflow-wrap:anywhere] ' +
    (selected
      ? 'border-brand bg-[#eef5f2] text-brand'
      : 'border-line bg-white text-ink hover:bg-canvas')
  );
}

function DecisionRow({
  d,
  busy,
  readOnly,
  resolve,
  visit,
}: {
  d: Decision;
  busy: boolean;
  readOnly: boolean;
  resolve: (r: Resolution, note: string) => void;
  visit: () => void;
}) {
  const [note, edit] = useState('');
  const [selection, choose] = useState<number | 'custom' | null>(null);
  const options = d.suggested_options ?? [];
  const effectiveNote = typeof selection === 'number' ? (options[selection] ?? '') : note;
  const disabled = busy || readOnly;
  const withdrawn = d.category === 'async_withdrawn';
  const field = {
    'aria-label': d.title + '备注',
    maxLength: 1000,
    value: note,
    disabled,
  };
  return (
    <article className="grid min-w-0 gap-1.5 border-b border-line py-2 last:border-0">
      <strong className="text-[13px]">{d.title}</strong>
      {d.detail && <p className="m-0 text-xs text-muted">{d.detail}</p>}
      {external[d.category] ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button compact variant="secondary" onClick={visit}>
            {external[d.category]} ↗
          </Button>
          在原入口处理后，此项会自动移除。
        </div>
      ) : (
        <>
          {options.length ? (
            <div className="grid min-w-0 gap-1.5">
              {options.map((option, idx) => (
                <button
                  key={idx}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selection === idx}
                  className={choice(selection === idx) + ' cursor-pointer'}
                  onClick={() => choose(idx)}
                >
                  <span aria-hidden="true" className="shrink-0">
                    {idx + 1}.
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap">{option}</span>
                </button>
              ))}
              <label
                className={choice(selection === 'custom') + ' m-0 cursor-text flex-row font-normal'}
              >
                <span className="shrink-0" aria-hidden="true">
                  {options.length + 1}.
                </span>
                <input
                  {...field}
                  className="w-auto min-w-0 flex-1 border-0 bg-transparent p-0 text-[12.5px] focus:outline-none"
                  placeholder="其他：输入自定义裁决说明或备注（可选）…"
                  onFocus={() => choose('custom')}
                  onChange={(e) => {
                    choose('custom');
                    edit(e.target.value);
                  }}
                />
              </label>
            </div>
          ) : (
            <input
              {...field}
              className="w-full min-w-0 text-xs"
              placeholder="备注（可选）"
              onChange={(e) => edit(e.target.value)}
            />
          )}
          <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap gap-1.5">
              {d.node_id && !withdrawn && (
                <>
                  <Button
                    compact
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => resolve('defer_optional', effectiveNote)}
                  >
                    降为可选支线
                  </Button>
                  <Button
                    compact
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => resolve('mark_external_limit', effectiveNote)}
                  >
                    确认为客观受阻边界
                  </Button>
                </>
              )}
              <Button
                compact
                variant="secondary"
                disabled={disabled}
                onClick={() => resolve('dismiss', effectiveNote)}
              >
                {withdrawn ? '已知晓并关闭' : '忽略关闭'}
              </Button>
            </div>
            {!withdrawn && (
              <Button
                compact
                variant="secondary"
                className="ml-auto font-semibold"
                disabled={disabled}
                onClick={() => resolve('resolved', effectiveNote)}
              >
                标记已解决
              </Button>
            )}
          </div>
        </>
      )}
    </article>
  );
}

export function AutopilotSummaryCard({
  task,
  branch,
  view,
  readOnly,
  refresh,
  open,
  cmd,
}: PauseProps) {
  const s = view.active_session;
  const navRequest = useRef<AbortController | null>(null);
  const [navError, setNavError] = useState('');
  useEffect(() => () => navRequest.current?.abort(), [task.id, branch, s?.id, s?.segment_index]);
  if (!s || !pausedStatus(s.status)) return null;
  const session = s,
    dispute = s.pending_decisions.some((d) => d.category === 'evaluation_dispute');
  const recent =
    view.recent_evaluations.find((r) => r.status === 'rejected') ?? view.recent_evaluations[0];
  const verdict =
    recent?.verdict_json && typeof recent.verdict_json === 'object'
      ? (recent.verdict_json as Record<string, unknown>)
      : {};
  function resolve(d: Decision, resolution: Resolution, note: string) {
    const body = {
      resolution,
      expected_revision: session.revision,
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    void cmd.execute(
      [d.id, body],
      (operation_id, sig) =>
        resolveAutopilotDecision(task.id, d.id, { ...body, operation_id }, sig),
      (v) => {
        publishResult(task.id, branch, v);
        refresh();
      },
      () => refresh(),
    );
  }
  function visit(d: Decision) {
    navRequest.current?.abort();
    setNavError('');
    const id = d.ref_id;
    if (d.category === 'download') {
      window.dispatchEvent(new CustomEvent('workbench:focus-download', { detail: id }));
      return;
    }
    const go = (q: Record<string, string>) =>
      open(
        companionTab(
          'research',
          path(task.id, branch, 'experiments', q),
          '研发工作台 · ' + task.title,
        ),
      );
    if (d.category === 'coding' && id) {
      const controller = new AbortController();
      navRequest.current = controller;
      void api<{ delegation: { series_id: string; branch_id: string } }>(
        researchApi(task.id) + '/coding-delegations/' + encodeURIComponent(id),
        { signal: controller.signal },
      )
        .then((v) => {
          if (controller.signal.aborted) return;
          if (v.delegation.branch_id === branch) go({ series: v.delegation.series_id });
          else setNavError('此编码委派不属于当前分支，请刷新后再查看。');
        })
        .catch(() => {
          if (!controller.signal.aborted) setNavError('暂时无法定位外部编码，请重试。');
        });
      return;
    }
    go({
      ...(d.node_id && { node: d.node_id }),
      ...(id &&
        (d.category === 'lock_verifier' ? { series: id, view: 'verifier' } : { attempt: id })),
    });
  }
  const title = dispute
    ? '独立验收连续打回，需你核对'
    : s.status === 'checkpoint_paused'
      ? '阶段检查点已安全停顿'
      : s.status === 'interrupted'
        ? '持续推进已中断，现场已保留'
        : '待你拍板汇总卡';
  return (
    <section
      data-research-controls
      aria-label="待你拍板汇总卡"
      className={
        'mx-auto grid w-full max-w-[74ch] min-w-0 gap-3 rounded-2xl border bg-white p-[13px] text-[13px] leading-relaxed [overflow-wrap:anywhere] md:px-[18px] md:py-4 ' +
        (s.status === 'checkpoint_paused' ? 'border-[#cde0d8]' : 'border-[#eed7ab]')
      }
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-base font-semibold">{title}</h2>
          <StatusPill tone={s.status === 'checkpoint_paused' ? 'success' : 'warning'}>
            {statusLabels[s.status]}
          </StatusPill>
        </div>
        <Button
          compact
          variant="secondary"
          onClick={() =>
            open(
              companionTab(
                'research',
                path(task.id, branch, 'brief', { doc: 'handoff_md' }),
                '研发工作台 · ' + task.title,
              ),
            )
          }
        >
          查看交接单 ↗
        </Button>
      </header>
      <p className="m-0 py-1 text-control">
        {s.stop_reason || '已保留当前进度。核对待办后可继续推进，也可以切回逐轮协作。'}
      </p>
      {dispute && (
        <div className="grid gap-1 border-b border-line py-2">
          <strong>最近评审缺口</strong>
          {typeof verdict.summary === 'string' && verdict.summary}
          {Array.isArray(verdict.missing_items) &&
            verdict.missing_items
              .filter((v): v is string => typeof v === 'string')
              .map((x, i) => <span key={i}>{x}</span>)}
          <div className="flex flex-wrap gap-3">
            {recent?.evaluator_run_id && (
              <Link to={'/runs/' + encodeURIComponent(recent.evaluator_run_id)}>
                查看只读评审子任务 ↗
              </Link>
            )}
            <Link to={path(task.id, branch, 'deliveries')}>查看打回历史 ↗</Link>
            <Link to={path(task.id, branch, 'brief', { doc: 'plan_md' })}>编辑 PLAN.md ↗</Link>
          </div>
        </div>
      )}
      {s.pending_decisions.filter((d) => d.category !== 'evaluation_dispute').map((d) => (
        <DecisionRow
          key={d.id}
          d={d}
          readOnly={readOnly}
          busy={cmd.busy}
          visit={() => visit(d)}
          resolve={(r, n) => resolve(d, r, n)}
        />
      ))}
      {!s.pending_decisions.length && <p className="my-1">没有待处理事项，可以继续推进。</p>}
      <Ledger task={task.id} branch={branch} s={s} />
      {navError && <ErrorBox message={navError} />}
    </section>
  );
}

export function AutopilotResumeBar({ task, branch, view, readOnly, refresh, cmd }: PauseProps) {
  const [guidance, edit] = useState('');
  const id = useId();
  const s = view.active_session;
  if (!s || !pausedStatus(s.status)) return null;
  const count = s.pending_decisions.length;
  const unavailable = readOnly || !view.feature_enabled;
  function action(action: 'switch_step' | 'resume') {
    const body = {
      action,
      expected_control_version: task.control_version,
      branch_id: branch,
      ...(action === 'resume' && guidance.trim() ? { guidance: guidance.trim() } : {}),
    };
    void cmd.execute(
      body,
      (operation_id, sig) => controlAutopilot(task.id, { ...body, operation_id }, sig),
      (v) => {
        if (action === 'resume') edit('');
        publishResult(task.id, branch, v);
        refresh();
      },
      () => refresh(),
    );
  }
  return (
    <section
      data-research-controls
      aria-label="持续推进续跑操作"
      className="mb-1.5 grid min-w-0 gap-1.5 rounded-[14px] border border-line bg-white px-3 py-2 text-xs shadow-sm"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <StatusPill tone={s.status === 'checkpoint_paused' ? 'success' : 'warning'}>
          {statusLabels[s.status]}
        </StatusPill>
        <span className="text-control tabular-nums">
          {count ? '剩余 ' + count + ' 项待拍板' : '全部已处理，可继续推进'}
        </span>
        <input
          className="h-[34px] min-w-0 flex-[1_1_100%] px-2.5 py-1 text-xs md:h-7 md:flex-[1_1_160px]"
          aria-label="补充续跑指引"
          placeholder="补充续跑指引（可选）"
          maxLength={2000}
          value={guidance}
          disabled={cmd.busy || unavailable}
          aria-describedby={unavailable ? id : undefined}
          onChange={(e) => edit(e.target.value)}
        />
        <div className="ml-auto flex flex-wrap justify-end gap-1.5">
          <Button
            compact
            variant="secondary"
            disabled={cmd.busy || readOnly}
            aria-describedby={readOnly ? id : undefined}
            onClick={() => action('switch_step')}
          >
            切回逐轮协作
          </Button>
          <Button
            compact
            disabled={cmd.busy || unavailable}
            aria-describedby={unavailable ? id : undefined}
            onClick={() => action('resume')}
          >
            继续推进
          </Button>
        </div>
      </div>
      {unavailable && (
        <span id={id} className="text-muted">
          {readOnly ? '当前分支只读。' : '持续推进已停用，可切回逐轮协作。'}
        </span>
      )}
      {cmd.error && <ErrorBox message={cmd.error} />}
    </section>
  );
}
