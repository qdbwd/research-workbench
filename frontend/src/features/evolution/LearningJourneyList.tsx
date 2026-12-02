import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { HistoryCleanupDialog } from '../../shared/ui/HistoryCleanupDialog';
import { ScrollPanel } from '../../shared/ui/ScrollPanel';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { EvolutionDiffView, type EvolutionDiff } from './EvolutionDiffView';

export type Job = {
  id: string;
  job_type?: 'memory_review' | 'skill_review' | 'combined_review' | 'curator';
  run_id: string;
  conversation_id: string | null;
  conversation_title?: string | null;
  trigger_kind?: string;
  created_at?: string;
  change_counts?: { applied: number; pending_review: number; rejected: number; rolled_back: number; total: number };
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  error_message: string | null;
};
export type Change = {
  id: string;
  job_id?: string | null;
  target_kind?: 'memory' | 'skill';
  target_id?: string | null;
  conversation_id: string | null;
  action: string;
  review_state: string;
  base_revision?: number | null;
  applied_revision?: number | null;
  created_at: string;
  diff_summary?: EvolutionDiff | null;
  evidence_refs?: {
    quote?: string;
    similarity?: number;
    telemetry?: { load_count?: number; failed_run_count?: number; correction_count?: number };
  } | null;
  security_scan_result?: { reasons?: string[] } | null;
};

const jobTypeLabels: Record<string, string> = {
  memory_review: '记忆复盘',
  skill_review: '技能复盘',
  combined_review: '联合复盘',
  curator: '周期整理',
};

const actions: Record<string, string> = {
  patch: '修补技能',
  archive: '归档技能',
  merge: '合并记忆',
  create: '新增记忆',
  update: '修改记忆',
  deprecate: '停用记忆',
};
const states: Record<string, string> = {
  pending_review: '待审核',
  applied: '已自动应用',
  approved: '已批准',
  rejected: '已驳回',
  skipped_conflict: '因修订冲突跳过',
  rolled_back: '已回滚',
  superseded: '已被替代',
};
export const reasonLabels: Record<string, string> = {
  target_unavailable: '目标不可用',
  manual_skill_review: '需要人工审阅技能差异',
  skill_high_failure: '近期失败或纠偏比例偏高',
  skill_stale: '长期未使用且有整理依据',
  skill_overlap: '技能方法重叠',
  memory_similarity: '记忆正文高度相似',
  memory_stale: '记忆已到复核期',
  security_scan: '安全扫描拦截',
  invalid_source_evidence: '缺少可核对的真人原话',
  target_not_read: '复盘未读取目标记忆',
  target_locked: '目标已锁定',
  target_revision_changed: '目标已有更新修订',
  invalid_proposal: '提案内容不符合记忆格式',
  automatic_write_disabled: '自动写入已关闭',
  target_pinned: '固定记忆需要人工审核',
  slot_capacity: '超过槽位字符上限',
  deprecation_requires_approval: '停用需要人工审核',
  automatic_write: '已按自动写入设置应用',
};
const jobLabels: Record<Job['status'], string> = {
  pending: '排队中',
  running: '复盘中',
  completed: '已完成',
  failed: '复盘失败',
  cancelled: '已取消',
  interrupted: '已中断',
};
const triggers: Record<string, string> = {
  manual: '手动触发', auto_threshold: '自动触发', high_signal: '纠偏或验收后触发', curator_schedule: '定期整理',
};
const terminalJobs = ['completed', 'failed', 'cancelled'];
const rowButton = 'button button-secondary button-compact';

function jobOutput(job: Job) {
  if (job.error_message) return job.error_message;
  const counts = job.change_counts;
  if (!counts) return '';
  if (!counts.total) return terminalJobs.includes(job.status) ? '核对无新增变更' : '等待生成变更';
  return [
    `已应用 ${counts.applied} 条`,
    `待审核 ${counts.pending_review} 条`,
    counts.rejected ? `已驳回 ${counts.rejected} 条` : '',
    counts.rolled_back ? `已回滚 ${counts.rolled_back} 条` : '',
    `共 ${counts.total} 条`,
  ].filter(Boolean).join(' · ');
}

export const evolutionTabClass =
  'border-b-2 border-transparent px-3 py-2 text-sm text-control aria-pressed:border-brand aria-pressed:font-semibold aria-pressed:text-brand';

export function PendingCount({ count }: { count: number }) {
  return count > 0 ? (
    <span
      aria-hidden="true"
      className="ml-1 rounded-full bg-[#f5f0e0] px-2 py-0.5 text-xs text-[#7a5d1c]"
    >
      {count}
    </span>
  ) : null;
}

export function ChangeCard({ change, refreshed, jobRunId }: { change: Change; refreshed: () => void; jobRunId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function resolve(action: 'approve' | 'reject' | 'rollback') {
    setBusy(true);
    setError('');
    try {
      await send(`/api/evolution/changes/${change.id}/${action}`);
      refreshed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  const { reason = '', reason_code = '', rollback_revision } = change.diff_summary ?? {};
  const { quote, telemetry, similarity } = change.evidence_refs ?? {};
  const { reasons } = change.security_scan_result ?? {};
  const pending = change.review_state === 'pending_review';
  const applied = ['applied', 'approved'].includes(change.review_state);
  const skill = change.target_kind === 'skill';
  const statusTone = pending ? 'warning' : applied ? 'success' : change.review_state === 'rejected' ? 'danger' : 'neutral';
  const summary = [reasonLabels[reason_code], reason].filter(Boolean).join(' · ');
  const subsection = 'mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted before:inline-block before:size-1.5 before:rounded-full before:bg-brand';
  return <article className={'min-w-0 overflow-hidden rounded-2xl border bg-white [overflow-wrap:anywhere] ' + (pending ? 'border-[#fde68a]' : 'border-line')}>
    <header className={'flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5 ' + (pending ? 'border-[#fde68a] bg-[#fef3c7]/35' : 'border-line bg-canvas/70')}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={skill ? 'success' : 'neutral'} square>{skill ? '技能补丁' : '长期记忆'}</StatusPill>
        <h3 className="m-0 text-[15px] font-semibold">
          {skill && change.target_id ? change.target_id : actions[change.action] ?? change.action}
        </h3>
        <StatusPill tone={statusTone}>{states[change.review_state] ?? change.review_state}</StatusPill>
        <time className="text-xs text-muted" dateTime={change.created_at}>{new Date(change.created_at).toLocaleString('zh-CN')}</time>
      </div>
      <div className="flex flex-wrap gap-2">
        {change.conversation_id && <Link className={rowButton} to={'/chat/' + change.conversation_id}>来源会话 <span aria-hidden="true">↗</span></Link>}
        {jobRunId && <Link className={rowButton} to={'/runs/' + jobRunId}>所属复盘任务</Link>}
      </div>
    </header>
    <div className="space-y-4 p-5">
      <section>
        <h4 className={subsection}>改动说明</h4>
        <p className="m-0 text-[13.5px] leading-relaxed">{summary || actions[change.action] || change.action}</p>
      </section>
      {(quote || telemetry || typeof similarity === 'number') && <section>
        <h4 className={subsection}>{quote ? '触发依据（来源会话用户原话）' : '触发依据'}</h4>
        {quote && <blockquote className="m-0 rounded-xl border border-line border-l-[3px] border-l-brand bg-canvas px-4 py-2.5 text-[13px] leading-relaxed text-control">{quote}</blockquote>}
        {telemetry && <p className="m-0 mt-1 text-xs text-muted">
          读取 {telemetry.load_count ?? 0} 次 · 失败 {telemetry.failed_run_count ?? 0} · 纠偏 {telemetry.correction_count ?? 0}
        </p>}
        {typeof similarity === 'number' && <p className="m-0 mt-1 text-xs text-muted">相似度 {Math.round(similarity * 100)}%</p>}
      </section>}
      {(change.diff_summary?.unified_diff || Object.keys(change.diff_summary?.after ?? {}).length > 0) && <section>
        <h4 className={subsection}>改动内容对比{skill && '（Diff）'}</h4>
        <EvolutionDiffView diff={change.diff_summary} />
      </section>}
      {reasons?.length ? <ul className="m-0 list-disc rounded-lg border border-[#f5c2c0] bg-[#fef2f2] p-3 pl-7 text-sm text-danger">
        {reasons.map(item => <li key={item}>{item}</li>)}
      </ul> : null}
      <ErrorBox message={error} />
    </div>
    {(pending || applied || rollback_revision) && <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-canvas/50 px-5 py-3">
      <span className="text-xs text-muted">
        {rollback_revision ? '回滚修订 ' + rollback_revision : applied && change.applied_revision
          ? (skill ? '已写入技能版本 r' : '已写入记忆修订 r') + change.applied_revision : ''}
      </span>
      <div className="flex flex-wrap gap-2">
        {pending && <>
          <Button type="button" variant="danger" compact disabled={busy} onClick={() => void resolve('reject')}>驳回建议</Button>
          <Button type="button" compact disabled={busy} onClick={() => void resolve('approve')}>批准并应用</Button>
        </>}
        {applied && <Button type="button" variant="danger" compact disabled={busy} onClick={() => void resolve('rollback')}>单项回滚</Button>}
      </div>
    </footer>}
  </article>;
}

export function LearningJourneyList({
  version,
  refreshed,
  targetKind,
  initialKind = 'all',
  allowKindFilter = false,
  jobId,
  showJobs = true,
  pendingOnly = false,
}: {
  version: string;
  refreshed: () => void;
  targetKind?: 'all' | 'memory' | 'skill';
  initialKind?: 'all' | 'memory' | 'skill';
  allowKindFilter?: boolean;
  jobId?: string;
  showJobs?: boolean;
  pendingOnly?: boolean;
}) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [cancelId, setCancelId] = useState('');
  const [deleting, setDeleting] = useState<Job>();
  const [busy, setBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [cleanup, setCleanup] = useState(false);
  const [notice, setNotice] = useState('');
  const guide = useFeatureGuide('功能说明', [
    '后台复盘从对话纠正与已验收成果中提炼长期记忆和技能补丁。任务在上方，具体改动在下方。',
    '在待审核中核对改动依据，或从任务详情查看复盘过程。也可按需发起一次手动复盘。',
    '删除复盘任务历史会保留已生效的记忆和技能。待审核记录受保护，已应用的改动可单项回滚。',
  ]);
  const [filter, setFilter] = useState(pendingOnly ? 'pending_review' : 'all');
  const [kindFilter, setKindFilter] = useState<'all' | 'memory' | 'skill'>(
    targetKind ?? initialKind,
  );
  useEffect(() => {
    if (allowKindFilter && !targetKind) setKindFilter(initialKind);
  }, [allowKindFilter, initialKind, targetKind]);
  const effectiveKind = targetKind ?? (allowKindFilter ? kindFilter : 'all');
  const key = `${version}:${tick}`;
  const query = effectiveKind && effectiveKind !== 'all' ? '?target_kind=' + effectiveKind : '';
  const changes = useResource<Change[]>('/api/evolution/changes' + query, key);
  const jobs = useResource<Job[]>(showJobs ? '/api/evolution/jobs?limit=15' : null, key);
  const shownJobs = jobs.data?.filter((job) => {
    if (effectiveKind === 'all') return true;
    if (effectiveKind === 'skill')
      return job.job_type === 'skill_review' || job.job_type === 'combined_review';
    return !job.job_type || job.job_type === 'memory_review' || job.job_type === 'combined_review';
  });
  const active = shownJobs?.some((job) => ['pending', 'running'].includes(job.status)) ?? false;
  const shown = changes.data?.filter(
    (item) =>
      (!jobId || item.job_id === jobId) &&
      (filter === 'all' ||
        (filter === 'applied'
          ? ['applied', 'approved'].includes(item.review_state)
          : item.review_state === filter)),
  );
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((value) => value + 1), 3000);
    return () => clearInterval(timer);
  }, [active]);

  async function cancel(job: Job) {
    setCancelId(job.id);
    setError('');
    try {
      await send(`/api/runs/${job.run_id}/cancel`);
      setTick((value) => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setCancelId('');
    }
  }

  function reload() {
    setTick(value => value + 1);
    refreshed();
  }

  async function deleteJob() {
    if (!deleting) return;
    setBusy(true);
    setDeleteError('');
    try {
      await send(`/api/evolution/jobs/${deleting.id}`, undefined, 'DELETE');
      setDeleting(undefined);
      setNotice('已删除 1 条复盘任务记录。');
      reload();
    } catch (failure) {
      setDeleteError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  const location = useLocation();
  const returnToReview = returnLinkState(location, '返回复盘中心');

  return (
    <section className="mb-5 min-w-0 space-y-4" aria-label="复盘记录">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="m-0 text-lg font-semibold">自进化中心</h2>
          {guide.trigger}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" compact onClick={() => setTick(value => value + 1)}>刷新记录</Button>
          {showJobs && <Button type="button" variant="danger" compact onClick={() => setCleanup(true)}>清理历史任务</Button>}
        </div>
      </div>
      {guide.panel}
      {allowKindFilter && <div
            role="group"
            aria-label="复盘对象类型"
            className="flex flex-wrap gap-1.5"
          >
            {([
              ['all', '全部对象'], ['memory', '长期记忆'], ['skill', '技能补丁'],
            ] as const).map(([id, label]) => <Button key={id} type="button" compact pill
              variant={effectiveKind === id ? 'primary' : 'secondary'} aria-pressed={effectiveKind === id}
              onClick={() => setKindFilter(id)}>{label}</Button>)}
          </div>}
      <ErrorBox message={error || changes.error || jobs.error} />
      {notice && <p role="status" className="m-0 text-xs text-brand">{notice}</p>}
      {showJobs && <ScrollPanel title="近期复盘任务" count={shownJobs?.length} note="自动清理：30 天前已结束任务">
        {jobs.loading && !shownJobs && <div className="p-4"><Loading /></div>}
        {shownJobs?.length === 0 && <p className="m-0 p-6 text-center text-xs text-muted">暂无近期复盘任务。</p>}
        {shownJobs?.map(job => {
          const pending = job.change_counts?.pending_review ?? 0;
          const removable = terminalJobs.includes(job.status) && !pending;
          const tone = pending ? 'warning' : job.status === 'failed' ? 'danger' : job.status === 'completed' ? 'success' : 'neutral';
          return <div key={job.id} className="flex flex-wrap items-center justify-between gap-3 bg-white px-4 py-3 transition-colors hover:bg-canvas/60">
            <div className="min-w-0 flex-1 basis-48 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {job.job_type && <StatusPill square tone="success">{jobTypeLabels[job.job_type] ?? job.job_type}</StatusPill>}
                <StatusPill tone={tone}>{jobLabels[job.status]}</StatusPill>
                <strong className="min-w-0 truncate text-[13px]" title={job.conversation_title ?? undefined}>
                  {job.conversation_title ?? (job.conversation_id ? '来源会话不可用' : '无关联会话')}
                </strong>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                {job.trigger_kind && <span>{triggers[job.trigger_kind] ?? job.trigger_kind}</span>}
                {job.created_at && <time dateTime={job.created_at}>{new Date(job.created_at).toLocaleString('zh-CN')}</time>}
                {jobOutput(job) && <span className="font-medium text-control">{jobOutput(job)}</span>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {job.run_id && <Link className={rowButton} to={'/runs/' + job.run_id} state={returnToReview}>任务详情 <span aria-hidden="true">↗</span></Link>}
              {job.conversation_id && job.conversation_title !== null && <Link className={rowButton} to={'/chat/' + job.conversation_id}>原会话</Link>}
              {['pending', 'running', 'interrupted'].includes(job.status) && <Button
                type="button" variant="secondary" compact disabled={Boolean(cancelId)} onClick={() => void cancel(job)}>取消复盘</Button>}
              <Button type="button" variant="danger" compact disabled={!removable}
                title={!removable ? '仅已结束且无待审核变更的任务可删除' : undefined}
                onClick={() => { setDeleteError(''); setDeleting(job); }}>删除</Button>
            </div>
          </div>;
        })}
      </ScrollPanel>}
      <nav aria-label="变更状态" className="my-3 flex flex-wrap gap-2">
        {(
          [
            ['all', '全部'],
            ['pending_review', '待审核'],
            ['applied', '已应用'],
            ['rejected', '已驳回'],
            ['rolled_back', '已回滚'],
          ] as const
        ).map(([id, label]) => (
          <Button
            key={id}
            type="button"
            variant={filter === id ? 'primary' : 'secondary'}
            compact pill
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
          >
            {label} ({changes.data?.filter(item => (!jobId || item.job_id === jobId) &&
              (id === 'all' || (id === 'applied' ? ['applied', 'approved'].includes(item.review_state) : item.review_state === id))).length ?? 0})
          </Button>
        ))}
      </nav>
      {changes.loading && !changes.data && <Loading />}
      {shown?.length === 0 && <Empty title="当前筛选下还没有变更记录" />}
      {shown?.map((change) => (
        <ChangeCard key={change.id} change={change} refreshed={reload}
          jobRunId={jobs.data?.find(job => job.id === change.job_id)?.run_id} />
      ))}
      {deleting && <Dialog title="删除复盘任务记录？" size="narrow" neutralBackdrop busy={busy} onClose={() => setDeleting(undefined)} footer={<>
        <Button type="button" variant="secondary" compact disabled={busy} onClick={() => setDeleting(undefined)}>取消</Button>
        <Button type="button" variant="danger" compact disabled={busy} onClick={() => void deleteJob()}>确认删除</Button>
      </>}>
        <p className="m-0 text-[13px] leading-relaxed text-control">将从看板移除{deleting.conversation_title ? '「' + deleting.conversation_title + '」的' : '该'}复盘任务记录。已生效的长期记忆和技能版本将保留。</p>
        <ErrorBox message={deleteError} />
      </Dialog>}
      {cleanup && <HistoryCleanupDialog title="清理已结束的复盘任务历史" url="/api/evolution/jobs/cleanup" field="scope"
        scopes={[{ value: 'finished_no_pending', label: '已结束且无待审核变更' }]}
        description="仅清理已完成、已失败或已取消且没有待审核变更的复盘任务记录。已应用的长期记忆和技能版本将保留。"
        confirmLabel="确认清理" onClose={() => setCleanup(false)} onDone={result => {
          setCleanup(false);
          setNotice('已清理 ' + result.deleted + ' 条复盘任务记录。');
          reload();
        }} />}
    </section>
  );
}
