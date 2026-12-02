import { Select } from '../../shared/ui/Select';
import { useId, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { FileCheck } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { returnLinkState, WorkbenchPanel } from '../../shared/ui/Workbench';
import { researchApi, researchPath, revisionSuffix, type ResearchTask } from './api';
import type { MapEvidence } from './mapApi';

type ReviewAction = 'accept' | 'request_changes';
type Delivery = {
  id: string;
  branch_id: string;
  branch_name: string;
  branch_archived: boolean;
  source_revision_id: string;
  submit_run_id: string;
  status: string;
  drain_state: string;
  evidence: MapEvidence[];
  blockers: { kind: string; id: string; status: string }[];
  content: {
    title: string;
    diagnosis: string;
    recommendations: string;
    limitations: string;
    materials: { source_id: string; source_version_id: string; title: string }[];
  };
  review_reason: string | null;
  created_at: string;
};

const statuses: Record<string, string> = {
  finalizing: '正在收尾', blocked: '收尾受阻', submitted: '待验收',
  accepted: '已通过验收', changes_requested: '已要求修订', superseded: '已被新版取代',
};

export function ResearchDeliveries({ task, onChanged }: {
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
}) {
  const formId = useId();
  const [params, setParams] = useSearchParams();
  const linked = params.get('delivery');
  const [open, setOpen] = useState(Boolean(linked));
  const [version, setVersion] = useState(0);
  const [selectedId, setSelectedId] = useState(linked);
  const [action, setAction] = useState<ReviewAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const base = researchApi(task.id);
  const result = useResource<{ items: Delivery[] }>(open ? base + '/deliveries' : null, version);
  const items = result.data?.items ?? [];
  const selected = items.find(row => row.id === selectedId) ?? items[0];
  const selectedIsWriting = selected?.branch_id === (task.write_branch_id ?? task.main_branch_id);
  const canReview = selected?.status === 'submitted' && !selected.branch_archived &&
    (task.status === 'open' || task.status === 'awaiting_acceptance' || (!selectedIsWriting && task.status === 'completed'));

  function close() {
    setOpen(false);
    setAction(null);
    setError('');
    if (linked) setParams(previous => {
      const next = new URLSearchParams(previous);
      next.delete('delivery');
      return next;
    }, { replace: true });
  }

  async function update(reason?: string) {
    if (!selected || busy) return;
    const path = base + '/deliveries/' + encodeURIComponent(selected.id);
    const review = action && typeof reason === 'string' ? {
      action, reason, source_revision_id: selected.source_revision_id,
      expected_control_version: task.control_version,
    } : null;
    setBusy(true);
    setError('');
    try {
      if (review) {
        const signature = JSON.stringify([selected.id, review]);
        if (pending.current?.signature !== signature) {
          pending.current = { signature, key: crypto.randomUUID() };
        }
        const updated = await send<{ task: ResearchTask }>(path + '/review', {
          ...review, operation_id: pending.current.key,
        });
        onChanged(updated.task);
        pending.current = null;
      } else {
        await send(path + '/refresh');
        onChanged(await api<ResearchTask>(base));
      }
      setAction(null);
      setVersion(value => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        setAction(null);
        setVersion(value => value + 1);
        try {
          onChanged(await api<ResearchTask>(base));
        } catch (readFailure) {
          setError(messageOf(readFailure));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button type="button" className="button-secondary text-xs" onClick={() => setOpen(true)}>
        <FileCheck size={14} aria-hidden="true" /> 研发成果
      </Button>
      {open && <Dialog title="研发成果" busy={busy} onClose={close} footer={<>
        <Button type="button" className="button-secondary" disabled={busy} onClick={close}>关闭</Button>
        {selected && selected.drain_state !== 'settled' && <Button type="button" className="button-secondary"
          disabled={busy} onClick={() => void update()}>检查收尾状态</Button>}
        {canReview && !action && <>
          <Button type="button" className="button-secondary" onClick={() => setAction('request_changes')}>要求修订</Button>
          <Button type="button" onClick={() => setAction('accept')}>通过验收</Button>
        </>}
        {canReview && action && <Button type="submit" form={formId} disabled={busy}>
          {action === 'accept' ? '确认通过' : '确认要求修订'}
        </Button>}
      </>}>
        <ErrorBox message={error || result.error} />
        {!selected && !result.error && <p className="text-control">
          {result.loading ? '正在读取成果…' : '本任务尚未提交成果。'}
        </p>}
        {selected && <article className="grid gap-4">
          {items.length > 1 && <label className="grid gap-1 text-sm">提交记录
            <Select value={selected.id} onValueChange={(nextValue) => {
              setSelectedId(nextValue);
              setAction(null);
              setError('');
            }}>
              {items.map(row => <Select.Option key={row.id} value={row.id}>{row.content.title} · {row.branch_name} · {statuses[row.status]}</Select.Option>)}
            </Select>
          </label>}
          <div>
            <p role="status" className="m-0 text-sm font-medium text-brand">{statuses[selected.status]}</p>
            <h3 className="mt-1 mb-2 text-xl font-semibold">{selected.content.title}</h3>
            <Link to={researchPath(task.id) + revisionSuffix(selected.branch_id) + '/' + encodeURIComponent(selected.source_revision_id)}>
              查看固定研究版本
            </Link>
          </div>
          {([['诊断', selected.content.diagnosis], ['建议', selected.content.recommendations],
            ['限制', selected.content.limitations], ['验收意见', selected.review_reason]] as const)
            .filter(([, value]) => Boolean(value)).map(([label, value]) => <section key={label}>
              <h4 className="m-0 text-sm font-semibold">{label}</h4>
              <p className="mt-1 mb-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</p>
            </section>)}
          {selected.content.materials.length > 0 && <ul className="m-0 grid gap-1 text-sm">
            {selected.content.materials.map(material => <li key={material.source_version_id}>
              <Link to={`/sources/${encodeURIComponent(material.source_id)}?version=${encodeURIComponent(material.source_version_id)}`}>
                {material.title}
              </Link>
            </li>)}
          </ul>}
          {selected.evidence.length > 0 && <section>
            <h4 className="m-0 text-sm font-semibold">固定证据</h4>
            <ul className="mt-2 mb-0 grid gap-2 pl-4 text-sm">{selected.evidence.map(item => <li key={item.id}>
              {item.url ? <Link to={item.url}>{item.title ?? '固定来源'}</Link> : '原依据无法读取'}
              {item.available && item.quote && <p className="my-1 text-control">{item.quote}</p>}
            </li>)}</ul>
          </section>}
          {selected.blockers.length > 0 && <p className="m-0 text-sm text-control">
            仍有 {selected.blockers.length} 项运行或操作需要核对。{' '}
            <Link to={`/runs/${encodeURIComponent(selected.submit_run_id)}`}>查看运行记录</Link>
          </p>}
          {canReview && action && <form id={formId} onSubmit={event => {
            event.preventDefault();
            void update(String(new FormData(event.currentTarget).get('reason') ?? '').trim());
          }}>
            <label className="grid gap-1 text-sm font-semibold">
              {action === 'accept' ? '验收理由' : '修订要求'}
              <textarea name="reason" rows={3} maxLength={1000} required autoFocus />
            </label>
          </form>}
        </article>}
      </Dialog>}
    </>
  );
}

/** 研发工作台同页「研发成果」Tab：左成果历史列表、右结构化审阅正文与底部验收条。 */
export function EmbeddedResearchDeliveries({
  task,
  onChanged,
}: {
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
}) {
  const formId = useId();
  const location = useLocation();
  const returnToWorkbench = returnLinkState(location, '返回研发成果');
  const [params] = useSearchParams();
  const [version, setVersion] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(params.get('delivery'));
  const [action, setAction] = useState<ReviewAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const base = researchApi(task.id);
  const result = useResource<{ items: Delivery[] }>(base + '/deliveries', version);
  const items = result.data?.items ?? [];
  const selected = items.find((row) => row.id === selectedId) ?? items[0];
  const selectedIsWriting = selected?.branch_id === (task.write_branch_id ?? task.main_branch_id);
  const canReview =
    selected?.status === 'submitted' &&
    !selected.branch_archived &&
    (task.status === 'open' ||
      task.status === 'awaiting_acceptance' ||
      (!selectedIsWriting && task.status === 'completed'));

  async function update(reason?: string) {
    if (!selected || busy) return;
    const path = base + '/deliveries/' + encodeURIComponent(selected.id);
    const review =
      action && typeof reason === 'string'
        ? {
            action,
            reason,
            source_revision_id: selected.source_revision_id,
            expected_control_version: task.control_version,
          }
        : null;
    setBusy(true);
    setError('');
    try {
      if (review) {
        const signature = JSON.stringify([selected.id, review]);
        if (pending.current?.signature !== signature) {
          pending.current = { signature, key: crypto.randomUUID() };
        }
        const updated = await send<{ task: ResearchTask }>(path + '/review', {
          ...review,
          operation_id: pending.current.key,
        });
        onChanged(updated.task);
        pending.current = null;
      } else {
        await send(path + '/refresh');
        onChanged(await api<ResearchTask>(base));
      }
      setAction(null);
      setVersion((value) => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        setAction(null);
        setVersion((value) => value + 1);
        try {
          onChanged(await api<ResearchTask>(base));
        } catch (readFailure) {
          setError(messageOf(readFailure));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4">
      <ErrorBox message={error || result.error} />
      {!items.length && !result.error ? (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,0.85fr)_minmax(0,1.6fr)]">
          <WorkbenchPanel title="成果提交历史（0）">
            <div className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-6 text-center text-xs text-muted">
              {result.loading ? '正在读取成果…' : '本任务尚未提交阶段成果。'}
            </div>
          </WorkbenchPanel>
          <section className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-canvas/50 px-6 py-12 text-center">
            <span className="mb-3 grid size-10 place-items-center rounded-full bg-white text-brand shadow-xs">
              <FileCheck size={18} aria-hidden="true" />
            </span>
            <p className="m-0 text-sm font-semibold text-ink">
              {result.loading ? '正在读取成果…' : '等待阶段研发成果提交'}
            </p>
            <p className="mt-1.5 mb-0 max-w-md text-xs leading-relaxed text-muted">
              当研究地图与固定证据齐备后，助手会汇总核心诊断、落地建议与局限提交成果；届时可在此直接审阅固定资料并选择「要求修订」或「通过验收」。
            </p>
          </section>
        </div>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,0.85fr)_minmax(0,1.6fr)]">
          <WorkbenchPanel title={`成果提交历史（${items.length}）`}>
            <div className="grid gap-2">
              {items.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  aria-pressed={selected?.id === row.id}
                  onClick={() => {
                    setSelectedId(row.id);
                    setAction(null);
                    setError('');
                  }}
                  className={`grid w-full cursor-pointer gap-1.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                    selected?.id === row.id
                      ? 'border-brand bg-[#eef5f2]'
                      : 'border-line bg-white hover:border-[#c5d6cf] hover:bg-canvas/60'
                  }`}
                >
                  <span className="flex items-center justify-between gap-2 text-[11px]">
                    <span
                      className={`rounded-full px-2 py-0.5 font-medium ${
                        row.status === 'accepted'
                          ? 'bg-[#e3f1e8] text-brand'
                          : row.status === 'submitted'
                            ? 'bg-[#fef3c7] text-[#b45309]'
                            : 'bg-canvas text-control'
                      }`}
                    >
                      {statuses[row.status] ?? row.status}
                    </span>
                    <span className="text-muted">{row.branch_name}</span>
                  </span>
                  <span className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">
                    {row.content.title}
                  </span>
                  <span className="text-[11px] text-muted">
                    {new Date(row.created_at).toLocaleString('zh-CN')} · {row.content.materials.length}{' '}
                    份材料 · {row.evidence.length} 条证据
                  </span>
                </button>
              ))}
            </div>
          </WorkbenchPanel>

          {selected && (
            <section className="min-w-0 rounded-2xl border border-line bg-white p-5 md:p-6">
              <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="mb-1.5 flex flex-wrap items-center gap-2">
                    <span
                      role="status"
                      className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        selected.status === 'accepted'
                          ? 'bg-[#eef5f2] text-brand'
                          : selected.status === 'submitted'
                            ? 'bg-[#fef3c7] text-[#b45309]'
                            : 'bg-canvas text-control'
                      }`}
                    >
                      {statuses[selected.status] ?? selected.status}
                    </span>
                    <span className="rounded-full border border-line bg-canvas px-2.5 py-0.5 text-xs text-control">
                      分支 {selected.branch_name}
                    </span>
                  </div>
                  <h3 className="m-0 text-lg font-semibold text-ink [overflow-wrap:anywhere]">
                    {selected.content.title}
                  </h3>
                </div>
                <Link
                  to={
                    researchPath(task.id) +
                    revisionSuffix(selected.branch_id) +
                    '/' +
                    encodeURIComponent(selected.source_revision_id)
                  }
                  state={returnToWorkbench}
                  className="button button-secondary rounded-full text-xs"
                >
                  查看固定研究版本 ↗
                </Link>
              </div>

              <div className="grid gap-3">
                {(
                  [
                    ['核心诊断', selected.content.diagnosis],
                    ['落地建议', selected.content.recommendations],
                    ['已知局限', selected.content.limitations],
                    ['验收意见', selected.review_reason],
                  ] as const
                )
                  .filter(([, value]) => Boolean(value))
                  .map(([label, value]) => (
                    <section
                      key={label}
                      className="rounded-xl border border-[#eef0f2] bg-canvas/50 px-4 py-3"
                    >
                      <h4 className="m-0 mb-1.5 text-xs font-semibold text-muted">{label}</h4>
                      <p className="m-0 text-sm leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                        {value}
                      </p>
                    </section>
                  ))}

                {selected.content.materials.length > 0 && (
                  <section className="rounded-xl border border-[#eef0f2] px-4 py-3">
                    <h4 className="m-0 mb-2 text-xs font-semibold text-muted">
                      锚定的固定资料（{selected.content.materials.length}）
                    </h4>
                    <div className="flex flex-wrap gap-2">
                      {selected.content.materials.map((material) => (
                        <Link
                          key={material.source_version_id}
                          to={`/sources/${encodeURIComponent(material.source_id)}?version=${encodeURIComponent(material.source_version_id)}`}
                          state={returnToWorkbench}
                          className="rounded-full border border-line bg-canvas px-3 py-1 text-xs font-medium text-brand hover:border-[#cde0d8] hover:bg-[#eef5f2] hover:no-underline"
                        >
                          {material.title}
                        </Link>
                      ))}
                    </div>
                  </section>
                )}

                {selected.evidence.length > 0 && (
                  <section className="rounded-xl border border-[#eef0f2] px-4 py-3">
                    <h4 className="m-0 mb-2 text-xs font-semibold text-muted">
                      固定证据引用（{selected.evidence.length}）
                    </h4>
                    <ul className="m-0 grid gap-2 pl-4 text-xs">
                      {selected.evidence.map((item) => (
                        <li key={item.id}>
                          {item.url ? (
                            <Link to={item.url} state={returnToWorkbench}>
                              {item.title ?? '固定来源'}
                            </Link>
                          ) : (
                            '原依据无法读取'
                          )}
                          {item.available && item.quote && (
                            <p className="mt-1 mb-0 text-control">{item.quote}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {selected.blockers.length > 0 && (
                  <p className="m-0 text-xs text-control">
                    仍有 {selected.blockers.length} 项运行或操作需要核对。{' '}
                    <Link
                      to={`/runs/${encodeURIComponent(selected.submit_run_id)}`}
                      state={returnToWorkbench}
                    >
                      查看运行记录 →
                    </Link>
                  </p>
                )}

                {canReview && action && (
                  <form
                    id={formId}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void update(
                        String(new FormData(event.currentTarget).get('reason') ?? '').trim(),
                      );
                    }}
                    className="rounded-xl border border-[#cde0d8] bg-[#eef5f2]/60 p-4"
                  >
                    <label className="m-0 grid gap-1.5 text-sm font-semibold">
                      {action === 'accept' ? '验收理由' : '修订要求'}
                      <textarea name="reason" rows={3} maxLength={1000} required autoFocus />
                    </label>
                  </form>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
                <span className="text-xs text-muted">
                  验收通过后任务将标记为已完成；后续仍可从任意固定提交分叉重开新一轮。
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {selected.drain_state !== 'settled' && (
                    <Button
                      type="button"
                      className="button-secondary rounded-full text-xs"
                      disabled={busy}
                      onClick={() => void update()}
                    >
                      检查收尾状态
                    </Button>
                  )}
                  {canReview && !action && (
                    <>
                      <Button
                        type="button"
                        className="button-secondary rounded-full text-xs"
                        onClick={() => setAction('request_changes')}
                      >
                        要求修订
                      </Button>
                      <Button
                        type="button"
                        className="rounded-full text-xs"
                        onClick={() => setAction('accept')}
                      >
                        通过验收
                      </Button>
                    </>
                  )}
                  {canReview && action && (
                    <>
                      <Button
                        type="button"
                        className="button-quiet rounded-full text-xs"
                        disabled={busy}
                        onClick={() => setAction(null)}
                      >
                        取消
                      </Button>
                      <Button type="submit" form={formId} className="rounded-full text-xs" disabled={busy}>
                        {action === 'accept' ? '确认通过' : '确认要求修订'}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
