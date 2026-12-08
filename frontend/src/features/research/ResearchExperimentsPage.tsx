import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { BackLink, returnLinkState, WorkbenchHeading, WorkbenchPanel } from '../../shared/ui/Workbench';
import { displayResearchTitle, researchApi, researchPath, revisionSuffix, type ResearchTask } from './api';

export type ResearchExperimentAttempt = {
  id: string;
  branch_id: string;
  status: string;
  question: string;
  hypothesis: string;
  source_revision_id: string;
  reason: string | null;
  evidence_id: string | null;
  image: string;
  script_sha256: string;
  input_sha256: string;
  timeout_seconds: number;
  case_count: number;
  reproduced_from: string | null;
  result: {
    conclusion: string;
    limitation: string;
    cases: {
      id: string;
      fault: string;
      observed_context_has_gold: boolean;
      reranked_context_has_gold: boolean;
      observed_answer_correct: boolean;
    }[];
  } | null;
};
type Attempt = ResearchExperimentAttempt;

type Action = 'approve' | 'cancel' | 'reproduce' | 'acknowledge_stop';
const labels: Record<string, string> = {
  awaiting_approval: '待审批', approved: '已批准', dispatched: '等待执行器', running: '执行中',
  cancel_requested: '正在撤回', completed: '结果已收录', cancelled: '已取消', failed: '执行失败',
  timed_out: '执行超时', unknown: '状态未知', stale: '结果未采纳',
};
const faults: Record<string, string> = {
  retrieval_or_context_selection: '正确片段未进上下文', answer_misuse: '已有证据被误用', none_observed: '未发现这两类问题',
};
const actionLabels: Record<Action, string> = {
  approve: '审批实验', cancel: '撤回实验', reproduce: '准备复现', acknowledge_stop: '记录停止确认',
};
const inflight = ['approved', 'dispatched', 'running', 'cancel_requested'];

export function ResearchExperimentResult({ result, status }: Pick<Attempt, 'result' | 'status'>) {
  if (!result) return null;
  return <div className="grid min-w-0 gap-3">
    {status === 'stale' && <p className="m-0 text-xs font-medium text-control">历史回执，仅供核对</p>}
    <div className="rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-4 py-3 text-sm text-[#1e463a]">
      <strong className="mb-1 block text-xs text-brand">实验结论与局限</strong>
      <p className="m-0 font-medium">{result.conclusion}</p>
      {result.limitation && <p className="mt-1.5 mb-0 text-xs text-control">{result.limitation}</p>}
    </div>
    {result.cases.length > 0 && <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-left text-xs">
        <thead><tr className="border-b border-line bg-canvas text-muted">
          <th className="px-3 py-2 font-semibold">样本</th>
          <th className="px-3 py-2 font-semibold">故障归因</th>
          <th className="px-3 py-2 font-semibold">上下文命中</th>
          <th className="px-3 py-2 font-semibold">原回答</th>
        </tr></thead>
        <tbody className="divide-y divide-line">
          {result.cases.map((row) => <tr key={row.id}>
            <td className="px-3 py-2 font-mono font-medium text-ink">{row.id}</td>
            <td className="px-3 py-2 text-control">{faults[row.fault] ?? row.fault}</td>
            <td className="px-3 py-2 text-control">
              {row.observed_context_has_gold ? '是' : '否'} →{' '}
              <strong className={row.reranked_context_has_gold ? 'text-brand' : 'text-control'}>
                {row.reranked_context_has_gold ? '是' : '否'}
              </strong>
            </td>
            <td className="px-3 py-2 text-control">{row.observed_answer_correct ? '正确' : '有误'}</td>
          </tr>)}
        </tbody>
      </table>
    </div>}
  </div>;
}

function ExperimentsScreen({ taskId, branchId, embedded = false }: { taskId: string; branchId?: string; embedded?: boolean }) {
  const location = useLocation();
  const returnToExp = returnLinkState(location, '返回独立实验');
  const base = researchApi(taskId);
  const [version, refresh] = useState(0);
  const [params] = useSearchParams();
  const effectiveBranch = branchId ?? params.get('branch') ?? undefined;
  const branchSuffix = effectiveBranch ? `?branch_id=${encodeURIComponent(effectiveBranch)}` : '';
  const [selection, setSelection] = useState<string>();
  const [action, setAction] = useState<Action>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ signature: string; operationId: string } | null>(null);
  const task = useResource<ResearchTask>(base + branchSuffix, version);
  const collection = useResource<{ enabled: boolean; items: Attempt[] }>(base + '/experiments' + branchSuffix, version);
  const selected = collection.data?.items.find(row => row.id === (selection ?? params.get('attempt'))) ?? collection.data?.items[0];
  const dataset = useResource<{ dataset: unknown }>(
    selected && action === 'approve' ? base + '/experiments/' + encodeURIComponent(selected.id) : null,
  );
  const observing = Boolean(collection.data?.items.some(row => inflight.includes(row.status)));

  useEffect(() => {
    if (!observing) return;
    const timer = window.setInterval(() => refresh(value => value + 1), 2500);
    return () => window.clearInterval(timer);
  }, [observing]);

  async function submit() {
    if (!task.data || !selected || !action || busy) return;
    const body = {
      action, reason, expected_revision_id: task.data.head.id,
      expected_control_version: task.data.control_version,
    };
    const signature = JSON.stringify([selected.id, body]);
    if (pending.current?.signature !== signature) {
      pending.current = { signature, operationId: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      const updated = await send<Attempt>(base + '/experiments/' + encodeURIComponent(selected.id),
        { ...body, operation_id: pending.current.operationId });
      pending.current = null;
      setAction(undefined);
      setReason('');
      setSelection(updated.id);
      refresh(value => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        pending.current = null;
        refresh(value => value + 1);
      }
    } finally {
      setBusy(false);
    }
  }

  return <div className={embedded ? 'min-w-0' : 'mx-auto max-w-6xl'}>
    {!embedded && <BackLink to={researchPath(taskId)}>返回研发任务</BackLink>}
    {!embedded && <WorkbenchHeading eyebrow={task.data ? displayResearchTitle(task.data.title, 36) : '研发工作台'} title="独立实验" />}
    <ErrorBox message={task.error || collection.error} />
    {collection.data?.enabled === false && <p className="mb-4 rounded-xl border border-line bg-canvas px-4 py-2.5 text-xs text-control">当前部署尚未配置独立执行器。</p>}
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,0.85fr)_minmax(0,1.6fr)]">
      <div className="min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto scrollbar-subtle">
      <WorkbenchPanel title={`实验尝试${collection.data?.items.length ? `（${collection.data.items.length}）` : ''}`}>
        {collection.data?.items.length ? <ul className="m-0 grid list-none gap-2 p-0">
          {collection.data.items.map(row => <li key={row.id}>
            <button type="button" aria-pressed={selected?.id === row.id} onClick={() => setSelection(row.id)}
              className={`grid w-full cursor-pointer gap-1.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${selected?.id === row.id ? 'border-brand bg-[#eef5f2]' : 'border-line bg-white hover:border-[#c5d6cf] hover:bg-canvas/60'}`}>
              <span className="flex items-center justify-between gap-2 text-[11px]">
                <span className={`rounded-full px-2 py-0.5 font-medium ${row.status === 'completed' ? 'bg-[#e3f1e8] text-brand' : row.status === 'awaiting_approval' ? 'bg-[#fef3c7] text-[#b45309]' : 'bg-canvas text-control'}`}>
                  {labels[row.status] ?? row.status}
                </span>
                <span className="text-muted">{row.case_count} 条样本</span>
              </span>
              <span className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">{row.question}</span>
            </button>
          </li>)}
        </ul> : <p className="text-sm text-muted">{collection.loading ? '正在读取实验…' : '本任务尚无实验提案。'}</p>}
      </WorkbenchPanel>
      </div>
      {selected ? <WorkbenchPanel title={selected.question}>
        <div className="grid gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ${selected.status === 'completed' ? 'bg-[#eef5f2] text-brand' : selected.status === 'awaiting_approval' ? 'bg-[#fef3c7] text-[#b45309]' : 'bg-canvas text-control'}`}>
              {labels[selected.status] ?? selected.status}
            </span>
            <div className="flex flex-wrap gap-3 text-xs">
              {task.data && <Link to={researchPath(taskId) + revisionSuffix(selected.branch_id) + '/' + selected.source_revision_id} state={returnToExp}>
                固定研究版本 ↗
              </Link>}
              {selected.evidence_id && <Link to={researchPath(taskId) + '/evidence/' + selected.evidence_id} state={returnToExp}>查看实验回执和全部指标 ↗</Link>}
            </div>
          </div>
          <div className="rounded-xl border border-[#eef0f2] bg-canvas px-4 py-3 text-sm leading-relaxed text-ink">
            <strong className="mb-1 block text-xs text-muted">实验假设</strong>
            {selected.hypothesis}
          </div>
          {selected.reason && <p className="m-0 text-sm text-control">{selected.reason}</p>}
          <ResearchExperimentResult result={selected.result} status={selected.status} />
          <dl className="m-0 grid gap-2 md:grid-cols-3 text-xs">
            <div className="rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2 break-all">
              <dt className="text-muted">执行镜像</dt>
              <dd className="mt-0.5 ml-0 font-mono text-ink">{selected.image}</dd>
            </div>
            <div className="rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2 break-all">
              <dt className="text-muted">脚本 SHA256</dt>
              <dd className="mt-0.5 ml-0 font-mono text-ink">{selected.script_sha256.slice(0, 16)}…</dd>
            </div>
            <div className="rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2 break-all">
              <dt className="text-muted">输入与超时</dt>
              <dd className="mt-0.5 ml-0 font-mono text-ink">{selected.case_count} 题 · {selected.timeout_seconds}s</dd>
            </div>
          </dl>
          {(task.data?.viewed_branch_archived || (task.data && task.data.status !== 'open')) && (
            <p className="m-0 rounded-xl border border-[#eed7ab] bg-[#fef8ec] px-3.5 py-2 text-xs text-[#80551d]" role="status">
              {task.data?.viewed_branch_archived
                ? '当前分支已归档为只读，无法审批、撤回或发起复现实验。'
                : '当前研发任务处于非进行中锁定态，实验仅支持只读查看。'}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {!task.data?.viewed_branch_archived && task.data?.status === 'open' && collection.data?.enabled && selected.status === 'awaiting_approval'
              && <Button type="button" className="rounded-full" onClick={() => setAction('approve')}>审批实验</Button>}
            {!task.data?.viewed_branch_archived && ['awaiting_approval', 'approved', 'dispatched', 'running'].includes(selected.status)
              && <Button type="button" className="button-secondary rounded-full" onClick={() => setAction('cancel')}>撤回实验</Button>}
            {!task.data?.viewed_branch_archived && selected.status === 'unknown' && <Button type="button" className="button-secondary rounded-full"
              onClick={() => setAction('acknowledge_stop')}>记录停止确认</Button>}
            {!task.data?.viewed_branch_archived && task.data?.status === 'open' && ['completed', 'failed', 'cancelled', 'timed_out', 'stale'].includes(selected.status)
              && <Button type="button" className="button-secondary rounded-full" onClick={() => setAction('reproduce')}>准备复现</Button>}
          </div>
        </div>
      </WorkbenchPanel> : (
        <section className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-canvas/50 px-6 py-12 text-center">
          <p className="m-0 text-sm font-semibold text-ink">
            {collection.loading ? '正在读取实验记录…' : '暂无待审批或已完成的独立实验'}
          </p>
          <p className="mt-1.5 mb-0 max-w-md text-xs leading-relaxed text-muted">
            当助手在研究过程中发现需要用固定数据集验证假设时，会提出独立实验提案；审批后在这里查看镜像/脚本摘要、结论与逐样本对比表。
          </p>
        </section>
      )}
    </div>
    {action && selected && <Dialog title={actionLabels[action]} busy={busy}
      onClose={() => { setAction(undefined); setError(''); }}
      footer={<>
        <Button type="button" className="button-secondary" disabled={busy} onClick={() => {
          setAction(undefined);
          setError('');
        }}>返回</Button>
        <Button type="button" disabled={busy || (action === 'approve' && !dataset.data)
          || (action === 'acknowledge_stop' && !reason.trim())} onClick={() => void submit()}>
          {action === 'approve' ? '确认批准固定输入' : '确认操作'}
        </Button>
      </>}>
      {action === 'approve' && <>
        <p>核对固定原文、问题、候选和原回答。本次批准只适用于所选尝试。</p>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">
          {dataset.data ? JSON.stringify(dataset.data.dataset, null, 2) : '正在读取固定输入…'}
        </pre>
      </>}
      {action === 'acknowledge_stop' && <label className="grid gap-2 text-sm">
        请记录如何确认执行器和该尝试的容器都已停止。
        <textarea value={reason} onChange={event => setReason(event.target.value)} maxLength={4000} rows={4} />
      </label>}
      {action === 'cancel' && <p>撤回本次授权，迟到结果保留供核对。</p>}
      {action === 'reproduce' && <p>沿用所选尝试的镜像、脚本和输入，为新尝试单独审批。</p>}
      <ErrorBox message={error || dataset.error} />
    </Dialog>}
  </div>;
}

export function ResearchExperimentsPage() {
  const { taskId } = useParams();
  return taskId ? <ExperimentsScreen key={taskId} taskId={taskId} /> : null;
}

export function EmbeddedResearchExperiments({ taskId, branchId }: { taskId: string; branchId?: string }) {
  return <ExperimentsScreen key={`${taskId}:${branchId ?? ''}`} taskId={taskId} branchId={branchId} embedded />;
}
