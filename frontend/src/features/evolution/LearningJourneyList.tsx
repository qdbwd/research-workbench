import { Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { HistoryCleanupDialog } from '../../shared/ui/HistoryCleanupDialog';
import { Select } from '../../shared/ui/Select';
import { ScrollPanel } from '../../shared/ui/ScrollPanel';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { EvolutionDiffView, hasEvolutionDiff, type EvolutionDiff } from './EvolutionDiffView';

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
  job_type?: Job['job_type'] | null;
  run_id?: string | null;
  target_kind?: 'memory' | 'skill';
  target_id?: string | null;
  target_available?: boolean;
  can_rollback?: boolean;
  rollback_unavailable_reason?: 'superseded' | 'locked' | 'removed' | 'archived' | null;
  resolved_at?: string | null;
  conversation_id: string | null;
  conversation_deleted?: boolean;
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
const rowButton = 'button button-secondary button-compact min-h-8';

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
  '-mb-px inline-flex max-md:mb-0 max-md:min-h-9 max-md:rounded-full max-md:border max-md:border-line max-md:bg-white max-md:aria-pressed:border-[#cde0d8] max-md:aria-pressed:bg-[#eef5f2] items-center gap-1.5 border-b-2 border-transparent px-3.5 pt-2 pb-2.5 text-sm font-medium text-control hover:text-ink aria-pressed:border-brand aria-pressed:font-semibold aria-pressed:text-brand';

export function PendingCount({ count }: { count: number }) {
  return count > 0 ? (
    <span
      aria-hidden="true"
      data-pending-count={count}
      className="rounded-full bg-[#fef3c7] px-[7px] py-px text-[11.5px] font-semibold text-[#b45309]"
    >
      {count}
    </span>
  ) : null;
}

export function ChangeCard({ change, refreshed, jobRunId, compactDiff = false, hideRunLink = false }: {
  change: Change;
  refreshed: () => void;
  jobRunId?: string;
  compactDiff?: boolean;
  hideRunLink?: boolean;
}) {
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
  const unavailable = change.target_available === false ? 'removed'
    : change.can_rollback === false ? change.rollback_unavailable_reason : null;
  const rollbackAllowed = applied && !unavailable && change.can_rollback !== false;
  const memoryLink = '/memories', toSkills = '/skills';
  const remedies = {
    removed: [skill ? '原技能已被移除，无法回滚或编辑' : '目标记忆已彻底删除，无法回滚', '', ''],
    superseded: skill
      ? ['后续已有新改动，无法直接一键回滚；可打开技能正文按需调整', '去编辑技能 ↗',
        change.target_id ? toSkills+'?edit='+encodeURIComponent(change.target_id) : toSkills]
      : ['该记忆后续已有新改动，无法直接一键回滚；可在记忆清单中查看修订历史或编辑', '去编辑记忆 ↗', memoryLink],
    locked: skill ? ['该技能已锁定，请先解锁后再回滚或编辑', '前往技能管理 ↗', toSkills]
      : ['该记忆已锁定，请先解锁后再回滚或编辑', '前往记忆清单 ↗', memoryLink],
    archived: ['该技能已归档，请先恢复归档后再回滚或编辑', '前往技能管理 ↗', toSkills],
  };
  const remedy = applied && unavailable ? remedies[unavailable] : null;
  const curator = change.job_type === 'curator';
  const runId = change.run_id ?? jobRunId;
  const statusTone = pending ? 'warning' : applied ? 'success' : change.review_state === 'rejected' ? 'danger' : 'neutral';
  const summary = [reasonLabels[reason_code], reason].filter(Boolean).join(' · ');
  const hasDiff = hasEvolutionDiff(change.diff_summary, compactDiff);
  const subsection = 'mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted before:inline-block before:size-1.5 before:rounded-full before:bg-brand';
  return <article className={'min-w-0 overflow-hidden rounded-xl border bg-white [overflow-wrap:anywhere] ' + (pending ? 'border-[#fde68a]' : 'border-line')}>
    <header className={'flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-[11px] ' + (pending ? 'border-[#fde68a] bg-[#fef3c7]/35' : 'border-line bg-canvas')}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={skill ? 'success' : 'neutral'} square>{skill ? '技能补丁' : '长期记忆'}</StatusPill>
        <h3 className="m-0 text-sm font-semibold">
          {skill && change.target_id ? change.target_id : actions[change.action] ?? change.action}
        </h3>
        <StatusPill tone={statusTone}>{states[change.review_state] ?? change.review_state}</StatusPill>
        <time className="text-xs text-muted" dateTime={change.created_at}>{new Date(change.created_at).toLocaleString('zh-CN')}</time>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!curator && change.conversation_deleted && <StatusPill tone="neutral">原会话已删除</StatusPill>}
        {!curator && !change.conversation_deleted && change.conversation_id && <Link className={rowButton} to={'/chat/' + change.conversation_id}>来源会话 <span aria-hidden="true">↗</span></Link>}
        {!hideRunLink && !change.conversation_deleted && runId && <Link className={rowButton} to={'/runs/' + runId}>{curator ? '所属整理任务' : '所属复盘任务'} <span aria-hidden="true">↗</span></Link>}
      </div>
    </header>
    <div className="grid gap-[11px] p-3.5">
      <section>
        <h4 className={subsection}>改动说明</h4>
        <p className="m-0 text-[13.5px] leading-relaxed">{summary || actions[change.action] || change.action}</p>
        {change.conversation_deleted && !summary && !hasDiff && (
          <p className="mt-1 mb-0 text-xs leading-relaxed text-muted">
            早期历史记录的改动说明与差异已在旧版删除原会话时清理；新生成的变更均完整保留改动理由与逐行对比。
          </p>
        )}
      </section>
      {(quote || telemetry || typeof similarity === 'number') && <section>
        <h4 className={subsection}>{quote ? '触发依据（来源会话用户原话）' : telemetry ? '使用遥测依据' : '触发依据'}</h4>
        {quote && <blockquote className="m-0 rounded-xl border border-line border-l-[3px] border-l-brand bg-canvas px-4 py-2.5 text-[13px] leading-relaxed text-control">{quote}</blockquote>}
        {telemetry && <p className="m-0 mt-1 text-xs text-muted">
          读取 {telemetry.load_count ?? 0} 次 · 失败 {telemetry.failed_run_count ?? 0} · 纠偏 {telemetry.correction_count ?? 0}
        </p>}
        {typeof similarity === 'number' && <p className="m-0 mt-1 text-xs text-muted">相似度 {Math.round(similarity * 100)}%</p>}
      </section>}
      {hasDiff && <section>
        <h4 className={subsection}>改动内容对比（Diff）</h4>
        <EvolutionDiffView diff={change.diff_summary} compact={compactDiff} />
      </section>}
      {reasons?.length ? <ul className="m-0 list-disc rounded-lg border border-[#f5c2c0] bg-[#fef2f2] p-3 pl-7 text-sm text-danger">
        {reasons.map(item => <li key={item}>{item}</li>)}
      </ul> : null}
      <ErrorBox message={error} />
    </div>
    {(pending || applied || rollback_revision) && <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-canvas px-3.5 py-2.5">
      <span className="text-xs text-muted">
        {remedy ? remedy[0]
          : rollback_revision ? '已回滚此次变更' : rollbackAllowed
            ? '已生效，支持单项回滚' : pending ? '批准后立即生效，支持单项回滚' : ''}
      </span>
      <div className="flex flex-wrap gap-2">
        {pending && <>
          <Button type="button" variant="danger" compact className="min-h-8" disabled={busy} onClick={() => void resolve('reject')}>驳回建议</Button>
          <Button type="button" compact className="min-h-8" disabled={busy} onClick={() => void resolve('approve')}>批准并应用</Button>
        </>}
        {remedy && remedy[2] && <Link className="button button-secondary button-compact max-md:min-h-9" to={remedy[2]}>{remedy[1]}</Link>}
        {rollbackAllowed && <Button type="button" variant="danger" compact className="min-h-8"
          disabled={busy}
          onClick={() => void resolve('rollback')}>单项回滚</Button>}
      </div>
    </footer>}
  </article>;
}

type JobScope = 'review' | 'curator';
type Kind = 'all' | 'memory' | 'skill';
const changeFilters = [
  ['all', '全部'],
  ['pending_review', '待审核'],
  ['applied', '已应用'],
  ['rejected', '已驳回'],
  ['rolled_back', '已回滚'],
] as const;
export type ChangeFilter = typeof changeFilters[number][0];

export function hasChangeState(item: Change, state: ChangeFilter) {
  return state === 'all' || item.review_state === state
    || (state === 'applied' && item.review_state === 'approved');
}

/** 待审核独立查询，避免较新的已处理记录挤掉早期仍未决的建议。 */
export function useEvolutionChanges(scope: JobScope, visible: boolean, version: string) {
  const filter = scope === 'curator' ? 'job_type=curator' : 'exclude_job_type=curator';
  const path = '/api/evolution/changes?' + filter + '&limit=100';
  const all = useResource<Change[]>(visible ? path : null, version);
  const pending = useResource<Change[]>(path + '&review_state=pending_review', version);
  const belongs = (item: Change) => (item.job_type === 'curator') === (scope === 'curator');
  const records = new Map(
    [...(pending.data ?? []), ...(all.data ?? [])].filter(belongs).map(item => [item.id, item]),
  );
  return {
    items: [...records.values()].sort((a, b) =>
      b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)),
    pendingCount: [...records.values()].filter(item => hasChangeState(item, 'pending_review')).length,
    loading: (all.loading && !all.data) || (pending.loading && !pending.data),
    error: all.error || pending.error,
  };
}

export function ChangeStateSelect({ items, value, onChange, curator = false }: {
  items: Change[];
  value: ChangeFilter;
  onChange: (value: ChangeFilter) => void;
  curator?: boolean;
}) {
  const ordered = curator ? [changeFilters[1], changeFilters[0], ...changeFilters.slice(2)] : changeFilters;
  const states = ordered.map(([id, label]) => ({
    id, label, count: items.filter(item => hasChangeState(item, id)).length,
  }));
  const selected = states.find(item => item.id === value)!;
  return <Select aria-label="变更状态" value={value} disabled={items.length === 0}
    onValueChange={next => onChange(next as ChangeFilter)}
    className={(curator ? 'w-[164px]' : 'w-[156px]') + ' [&>button]:min-h-8 [&>button]:rounded-lg [&>button]:px-2.5 [&>button]:py-1'}
    valueLabel={'状态：' + selected.label + ' (' + selected.count + ')'}>
    {states.map(item => <Select.Option key={item.id} value={item.id}>
      {item.label} ({item.count})
    </Select.Option>)}
  </Select>;
}

export function TimelineEmpty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="cursor-default px-[18px] py-[34px] text-center text-muted">
    <p className="mt-0 mb-1.5 text-sm font-semibold text-ink">{title}</p>
    {children && <p className="m-0 text-[12.5px]">{children}</p>}
  </div>;
}

export function LearningJourneyList({
  version, refreshed, poll, initialKind = 'all', records,
}: {
  version: string;
  refreshed: () => void;
  poll: () => void;
  initialKind?: Kind;
  records: ReturnType<typeof useEvolutionChanges>;
}) {
  const [error, setError] = useState('');
  const [cancelId, setCancelId] = useState('');
  const [deleting, setDeleting] = useState<Job>();
  const [busy, setBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [cleanup, setCleanup] = useState(false);
  const [cleanupChangesOpen, setCleanupChangesOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState<ChangeFilter>('all');
  const [kind, setKind] = useState<Kind>(initialKind);
  const [previousInitialKind, setPreviousInitialKind] = useState(initialKind);
  const [selectedJobId, setSelectedJobId] = useState('all');
  const location = useLocation();
  const returnToReview = returnLinkState(location, '返回复盘中心');

  const jobs = useResource<Job[]>('/api/evolution/jobs?exclude_job_type=curator&limit=15', version);
  const ordinaryJobs = jobs.data?.filter(job => job.job_type !== 'curator');
  const matchesKind = (job: Job, object: Kind) => object === 'all' || job.job_type === 'combined_review'
    || (object === 'memory' ? !job.job_type || job.job_type === 'memory_review' : job.job_type === 'skill_review');
  if (previousInitialKind !== initialKind) {
    setPreviousInitialKind(initialKind);
    setKind(initialKind);
    if (selectedJobId !== 'all' && !ordinaryJobs?.some(job => job.id === selectedJobId && matchesKind(job, initialKind))) {
      setSelectedJobId('all');
    }
  }
  const shownJobs = ordinaryJobs?.filter(job => matchesKind(job, kind)) ?? [];
  const selectedJob = shownJobs.find(job => job.id === selectedJobId);
  const ordinaryChanges = records.items.filter(item => kind === 'all' || item.target_kind === kind);
  const selectedQuery = new URLSearchParams({ exclude_job_type: 'curator', limit: '100', job_id: selectedJobId });
  if (kind !== 'all') selectedQuery.set('target_kind', kind);
  const jobChanges = useResource<Change[]>(selectedJob ? '/api/evolution/changes?' + selectedQuery : null, version);
  const scopedChanges = selectedJob
    ? (jobChanges.data ?? ordinaryChanges).filter(item => item.job_id === selectedJob.id && item.job_type !== 'curator')
    : ordinaryChanges;
  const visibleChanges = scopedChanges.filter(item => hasChangeState(item, filter));
  const active = ordinaryJobs?.some(job => job.status === 'pending' || job.status === 'running') ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
  }, [active, poll]);

  function selectKind(value: Kind) {
    setKind(value);
    if (!selectedJob || !matchesKind(selectedJob, value)) setSelectedJobId('all');
  }

  async function cancel(job: Job) {
    setCancelId(job.id);
    setError('');
    try {
      await send('/api/runs/' + job.run_id + '/cancel');
      refreshed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setCancelId('');
    }
  }

  async function deleteJob() {
    if (!deleting) return;
    setBusy(true);
    setDeleteError('');
    try {
      await send('/api/evolution/jobs/' + deleting.id, undefined, 'DELETE');
      if (selectedJobId === deleting.id) setSelectedJobId('all');
      setDeleting(undefined);
      setNotice('已删除 1 条复盘任务记录。');
      refreshed();
    } catch (failure) {
      setDeleteError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  const guide = useFeatureGuide('使用说明', {
    purpose: '查看后台复盘从对话纠正与已验收成果中提炼的长期记忆和技能补丁建议。',
    steps: [
      '点击左侧某次复盘任务可筛选该次产出的变更，在右侧核对依据与差异后批准或驳回。',
      '已生效的变更支持单项回滚；清理历史任务或无效记录不会影响已生效的记忆与技能。',
    ],
  });
  const jobRow = 'relative min-w-0 border-l-[3px] px-3.5 py-3 transition-colors hover:bg-canvas ';
  const activeRow = 'border-l-brand bg-[#eef5f2]';
  const scopedPending = ordinaryChanges.filter(item => hasChangeState(item, 'pending_review')).length;

  return <section className="mb-5 min-w-0" aria-label="复盘记录">
    <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="复盘对象类型">
        {([['all', '全部对象'], ['memory', '长期记忆'], ['skill', '技能补丁']] as const).map(([id, label]) =>
          <Button key={id} type="button" compact pill className="min-h-8"
            variant={kind === id ? 'primary' : 'secondary'} aria-pressed={kind === id}
            onClick={() => selectKind(id)}>{label}</Button>)}
        {guide.trigger}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" compact className="min-h-8" onClick={refreshed}>刷新记录</Button>
        <Button type="button" variant="danger" compact className="min-h-8" onClick={() => setCleanup(true)}>清理历史任务</Button>
      </div>
    </div>
    {guide.panel}
    <ErrorBox message={error || records.error || jobs.error} />
    {notice && <p role="status" className="mb-3 text-xs text-brand">{notice}</p>}
    <div className="grid min-w-0 items-start gap-4 min-[1101px]:grid-cols-[minmax(280px,350px)_minmax(0,1fr)]">
      <ScrollPanel compact title="近期复盘任务" count={shownJobs.length}
        note="自动清理：30 天前已结束" height="max-h-[480px]">
        {jobs.loading && !jobs.data && <Loading />}
        {!jobs.loading && shownJobs.length === 0 && <TimelineEmpty title="暂无近期复盘任务">
          完成高信号对话或点击顶部「立即复盘」后显示。
        </TimelineEmpty>}
        {shownJobs.length > 0 && <div className={jobRow + (selectedJob ? 'border-l-transparent' : activeRow)}>
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            <StatusPill square tone="success">汇总视图</StatusPill>
            <button type="button" aria-pressed={!selectedJob} onClick={() => setSelectedJobId('all')}
              className="cursor-pointer text-left text-[13px] font-semibold after:absolute after:inset-0">
              全部复盘变更
            </button>
          </div>
          <p className="m-0 text-[11.5px] text-muted">共 {ordinaryChanges.length} 条变更 ·
            <span className={scopedPending ? ' font-semibold text-[#b45309]' : ''}> 待审核 {scopedPending} 条</span>
          </p>
        </div>}
        {shownJobs.map(job => {
          const pending = job.change_counts?.pending_review ?? 0;
          const removable = terminalJobs.includes(job.status) && !pending;
          const tone = pending ? 'warning' : job.status === 'failed' ? 'danger' : job.status === 'completed' ? 'success' : 'neutral';
          const title = job.conversation_title ?? (job.conversation_id ? '来源会话不可用' : '无关联会话');
          return <div key={job.id} className={jobRow + (selectedJob?.id === job.id ? activeRow : 'border-l-transparent')}>
            <div className="mb-[5px] flex flex-wrap items-center gap-1.5">
              {job.job_type && <StatusPill square tone="success">{jobTypeLabels[job.job_type]}</StatusPill>}
              <StatusPill tone={tone}>{pending ? '待审核 ' + pending : jobLabels[job.status]}</StatusPill>
            </div>
            <button type="button" onClick={() => setSelectedJobId(job.id)}
              className="mb-1 block max-w-full cursor-pointer truncate text-left text-[13px] font-semibold after:absolute after:inset-0"
              title={title} aria-pressed={selectedJob?.id === job.id}>{title}</button>
            <div className="mb-1.5 flex flex-wrap gap-1.5 text-[11.5px] text-muted">
              {job.trigger_kind && <span>{triggers[job.trigger_kind] ?? job.trigger_kind} ·</span>}
              {job.created_at && <time dateTime={job.created_at}>{new Date(job.created_at).toLocaleString('zh-CN')}</time>}
            </div>
            <p className={'mt-0 mb-2 break-words text-xs ' + (job.error_message ? 'text-danger' : 'text-control')}>{jobOutput(job)}</p>
            <div className="relative z-10 flex w-fit flex-wrap gap-1.5">
              {job.run_id && <Link className={rowButton} to={'/runs/' + job.run_id} state={returnToReview}>任务详情 <span aria-hidden="true">↗</span></Link>}
              {job.conversation_id && job.conversation_title !== null
                && <Link className={rowButton} to={'/chat/' + job.conversation_id}>原会话 ↗</Link>}
              {['pending', 'running', 'interrupted'].includes(job.status) && <Button
                type="button" variant="secondary" compact className="min-h-8" disabled={Boolean(cancelId)}
                onClick={() => void cancel(job)}>取消复盘</Button>}
              <Button type="button" variant="subtleDanger" compact disabled={!removable}
                aria-describedby={!removable ? 'delete-reason-' + job.id : undefined}
                onClick={() => { setDeleteError(''); setDeleting(job); }}><Trash2 size={14} aria-hidden="true" />删除</Button>
            </div>
            {!removable && <p className="mt-1 mb-0 text-xs text-muted" id={'delete-reason-' + job.id}>
              仅已结束且无待审核变更的任务可删除
            </p>}
          </div>;
        })}
      </ScrollPanel>
      <ScrollPanel compact title="记忆与技能变更" count={visibleChanges.length} height="max-h-[480px]"
        actions={<div className="flex flex-wrap items-center gap-2">
          <ChangeStateSelect items={scopedChanges} value={filter} onChange={setFilter} />
          <Button type="button" variant="danger" compact className="min-h-8"
            onClick={() => setCleanupChangesOpen(true)}>清理已驳回 / 无效记录</Button>
          {selectedJob && <Button type="button" variant="secondary" compact className="button-quiet min-h-8"
            onClick={() => setSelectedJobId('all')}>查看全部变更</Button>}
        </div>}
        beforeScroll={<div className="border-b border-line bg-[#fcfdfd] px-3.5 py-2.5 text-[12.5px] text-control">
          {selectedJob ? <>正在查看：<strong>{selectedJob.conversation_title ?? '复盘任务'}</strong>
            {selectedJob.job_type && '（' + jobTypeLabels[selectedJob.job_type] + '）'}产出的 <strong>{scopedChanges.length}</strong> 条变更</>
            : <>当前范围：<strong>全部复盘任务</strong>产出的变更{shownJobs.length > 0 && '（点击左侧任务可定向筛选）'}</>}
        </div>}>
        <ErrorBox message={jobChanges.error} />
        {(records.loading || jobChanges.loading) && visibleChanges.length === 0 ? <Loading />
          : visibleChanges.length === 0 ? <TimelineEmpty title={selectedJob && scopedChanges.length === 0
            ? '本次复盘核对无新增变更' : '当前状态下没有变更记录'}>
            {scopedChanges.length > 0
              ? selectedJob ? '可切换上方状态筛选或点击「查看全部变更」。' : '可切换上方状态筛选。'
              : selectedJob && '可点击「查看全部变更」。'}
          </TimelineEmpty>
            : <div className="grid min-w-0 gap-3 p-3.5">
              {visibleChanges.map(change => <ChangeCard key={change.id} change={change} refreshed={refreshed} compactDiff
                jobRunId={shownJobs.find(job => job.id === change.job_id)?.run_id} />)}
            </div>}
      </ScrollPanel>
    </div>
    {deleting && <Dialog title="删除复盘任务记录？" size="narrow" neutralBackdrop busy={busy} onClose={() => setDeleting(undefined)} footer={<>
      <Button type="button" variant="secondary" compact disabled={busy} onClick={() => setDeleting(undefined)}>取消</Button>
      <Button type="button" variant="danger" compact disabled={busy} onClick={() => void deleteJob()}>确认删除</Button>
    </>}>
      <p className="m-0 text-[13px] leading-relaxed text-control">将从看板移除{deleting.conversation_title ? '「' + deleting.conversation_title + '」的' : '该'}复盘任务记录。已生效的长期记忆和技能版本将保留。</p>
      <ErrorBox message={deleteError} />
    </Dialog>}
    {cleanup && <HistoryCleanupDialog title="清理已结束的复盘任务历史" url="/api/evolution/jobs/cleanup" field="scope"
      scopes={[{ value: 'finished_no_pending', label: '已结束且无待审核变更' }]}
      description="仅清理已完成、已失败或已取消且没有待审核变更的复盘任务记录，并一并清除其关联的已驳回、冲突跳过与已被替代变更；已应用的长期记忆和技能版本将保留。"
      confirmLabel="确认清理" onClose={() => setCleanup(false)} onDone={result => {
        setCleanup(false);
        setSelectedJobId('all');
        setNotice('已清理 ' + result.deleted + ' 条复盘任务记录。');
        refreshed();
      }} />}
    {cleanupChangesOpen && <HistoryCleanupDialog title="清理已驳回 / 无效变更记录" url="/api/evolution/changes/cleanup" scopeKind="ordinary" field="scope"
      scopes={[{ value: 'non_applied', label: '所有已驳回、冲突跳过与已被替代记录（含孤儿历史）' }]}
      description="清理已驳回、因修订冲突跳过或已被替代的变更记录（包括原复盘任务已删除后的遗留记录）。待审核、已生效和已回滚记录不会被删除。"
      confirmLabel="确认清理" onClose={() => setCleanupChangesOpen(false)} onDone={result => {
        setCleanupChangesOpen(false);
        setNotice('已清理 ' + result.deleted + ' 条无效变更记录。');
        refreshed();
      }} />}
  </section>;
}
