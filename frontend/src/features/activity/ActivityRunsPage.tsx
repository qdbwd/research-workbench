import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { messageOf, send, usePagedResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { HistoryCleanupDialog } from '../../shared/ui/HistoryCleanupDialog';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Badge, Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { DeleteRunButton } from '../runs/DeleteRun';
import { runTitle } from '../runs/runPresentation';
import { AssetDeletionHistory } from '../sources/AssetDeletion';
import { ManagementActivity, useApplicationActivity } from './ApplicationActivity';

type View = 'attention' | 'active' | 'unread' | 'all';
type RunType = 'all' | 'conversation' | 'evolution';
const rowButton = 'button button-secondary button-compact';
type ActivityRun = {
  id: string; parent_id: null; conversation_id: string | null; kind: string; task: string; status: string;
  user_deleted_at?: string | null; created_at: string; answer: string; unread: boolean; attention: boolean;
  result_version: number; attention_reasons: string[]; child_count: number; href: string;
  children: { id: string; task: string; status: string; answer: string | null }[];
};
const views: [View, string][] = [['attention', '待处理'], ['active', '进行中'], ['unread', '新结果'], ['all', '全部']];
const reasons: Record<string, string> = { approval: '等待批准', input: '等待回答', unknown: '执行结果待核对', paused: '已暂停', recovery: '需要核对或恢复' };
const kinds: Record<string, string> = { agent: '智能体任务', material: '材料解析', context_compaction: '上下文压缩', memory_classification: '记忆分类', research: '研发任务', research_start: '研发任务登记', conversation_fork: '会话分支' };

function RunList({ view, runType }: { view: View; runType: RunType }) {
  const activity = useApplicationActivity();
  const { version } = useWorkspace();
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [seen, setSeen] = useState({ activity: activity.change, workspace: version });
  const [error, setError] = useState('');
  const [reading, setReading] = useState<string | null>(null);
  const changed = seen.activity !== activity.change || seen.workspace !== version;
  useEffect(() => {
    if (!expanded && changed) {
      setSeen({ activity: activity.change, workspace: version });
      setRefresh((value) => value + 1);
    }
  }, [expanded, changed, activity.change, version]);
  const rows = usePagedResource<ActivityRun>(`/api/activity/runs?view=${view}${runType === 'all' ? '' : `&run_type=${runType}`}`, refresh, true);
  function reload() {
    setExpanded(false); setSeen({ activity: activity.change, workspace: version }); setRefresh((value) => value + 1);
    activity.refresh();
  }
  return <>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted">{expanded && changed ? '任务状态有更新，刷新后显示最新列表。' : '查看结果与批准、回答、恢复任务相互独立。'}</p>
      <Button className="button-secondary" onClick={reload}>刷新任务列表</Button>
    </div>
    <ErrorBox message={error || rows.error || activity.error} />
    {view === 'attention' && <ManagementActivity />}
    <div className={rows.data.length ? 'divide-y divide-line overflow-hidden rounded-xl border border-line bg-white' : undefined}>
      {rows.data.map((run) => <article key={run.id} className="min-w-0 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <StatusPill square tone={run.kind.startsWith('research') ? 'success' : 'neutral'}>
              {run.kind === 'evolution_review' ? '后台复盘' : kinds[run.kind] ?? run.kind}
            </StatusPill>
            <strong className="min-w-0 break-words text-[13px]">{runTitle(run)}</strong>
            <time className="text-xs text-muted" dateTime={run.created_at}>{new Date(run.created_at).toLocaleString()}</time>
            {run.status === 'completed' ? <span className="text-xs text-muted">已完成</span> : <Badge status={run.status} />}
            {run.unread && <StatusPill tone="success">新结果</StatusPill>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
          {run.kind === 'evolution_review' ?
            <Link className={rowButton} to="/memories?tab=review">复盘记录</Link> :
            run.conversation_id && <Link className={rowButton} to={`/chat/${run.conversation_id}`}>回到对话 <span aria-hidden="true">↗</span></Link>}
          <Link className={rowButton} to={run.kind === 'evolution_review' ? `/runs/${run.id}/diagnostics` : run.href}>
            {run.kind === 'evolution_review' ? '诊断' : run.attention ? '查看并处理 →' : '查看任务详情'}
          </Link>
          {run.unread && <Button variant="secondary" compact disabled={reading === run.id} onClick={async () => {
            setReading(run.id); setError('');
            try { await send(`/api/activity/runs/${run.id}/read`, { version: run.result_version }); reload(); }
            catch (failure) { setError(messageOf(failure)); }
            finally { setReading(null); }
          }}>标为已读</Button>}
          <DeleteRunButton run={run} />
          </div>
        </div>
        {run.attention && <p className="my-3 text-sm text-amber-800">{run.attention_reasons.map((reason) => reasons[reason] ?? reason).join(' · ')}</p>}
        {run.answer && <p className="my-3 whitespace-pre-wrap break-words text-sm">{run.answer}</p>}
        {run.children.map((child) => <div key={child.id} className="my-2 border-l-2 border-line pl-3 text-sm">
          <Link className={rowButton} to={`/runs/${child.id}`}>{child.task}</Link> <Badge status={child.status} />
          {child.answer && <p className="my-1 whitespace-pre-wrap break-words text-muted">{child.answer}</p>}
        </div>)}
        {run.child_count > run.children.length && <Link className={rowButton} to={run.href}>查看全部 {run.child_count} 个子任务 →</Link>}
      </article>)}
    </div>
    {rows.loading && !rows.data.length && <Loading />}
    {!rows.loading && !rows.error && !rows.data.length && <Empty title={`暂无${views.find(([id]) => id === view)?.[1]}任务`}>
      可以通过上方分类查看其他任务。{view === 'attention' && '已读不会隐藏仍需处理的事项。'}
    </Empty>}
    {rows.next && <Button className="button-secondary mt-5" disabled={rows.loading} onClick={() => { setExpanded(true); void rows.loadMore(); }}>加载更多运行</Button>}
  </>;
}

export function ActivityRunsPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('view');
  const view: View = views.some(([id]) => id === raw) ? raw as View : 'attention';
  const { data } = useApplicationActivity();
  const { refresh } = useWorkspace();
  const [runType, setRunType] = useState<RunType>('all');
  const [cleanup, setCleanup] = useState(false);
  const [notice, setNotice] = useState('');
  return <>
    <PageTitle title="运行记录">
      <div className="flex flex-wrap items-center gap-2">
        <Select className="w-44" aria-label="运行类型" value={runType} onValueChange={value => {
          setRunType(value as RunType);
          if (value === 'evolution') setParams({ view: 'all' });
        }}>
          <Select.Option value="all">全部运行类型</Select.Option>
          <Select.Option value="conversation">仅对话与研发任务</Select.Option>
          <Select.Option value="evolution">仅后台复盘任务</Select.Option>
        </Select>
        <Button type="button" variant="danger" compact onClick={() => setCleanup(true)}>清理已结束旧记录</Button>
        <Link className="button button-secondary" to="/knowledge/reviews">查看知识变更 →</Link>
      </div>
    </PageTitle>
    <nav className="mb-4 flex flex-wrap gap-2" aria-label="任务分类">
      {views.map(([id, label]) => <Button key={id} className={id === view ? '' : 'button-secondary'} aria-pressed={id === view}
        onClick={() => setParams({ view: id })}>{label}{data ? ` ${data.counts[id]}` : ''}</Button>)}
    </nav>
    {notice && <p className="text-xs text-brand" role="status">{notice}</p>}
    <RunList key={view + runType} view={view} runType={runType} />
    <AssetDeletionHistory kind="run" />
    {cleanup && <HistoryCleanupDialog title="清理已结束的旧运行记录" url="/api/runs/cleanup" field="mode"
      scopes={[
        { value: 'older_than_days', label: '清理 30 天前已结束的运行', detail: '自动跳过活跃研发引用与待审核变更关联的运行' },
        { value: 'evolution_only', label: '仅清理已结束的后台复盘运行', detail: '释放后台复盘的运行详情，保留对话与研发记录' },
      ]}
      confirmLabel="开始安全清理" onClose={() => setCleanup(false)} onDone={result => {
        setCleanup(false);
        setNotice(`已受理 ${result.enqueued} 条运行记录清理${result.skipped_protected ? `，跳过 ${result.skipped_protected} 条受保护记录` : ''}。`);
        refresh();
      }} />}
  </>;
}
