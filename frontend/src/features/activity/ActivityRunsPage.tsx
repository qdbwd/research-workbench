import { formatDateTime } from '../../shared/utils/datetime';
import { Users, AlertTriangle, ArrowUpRight } from 'lucide-react';
import { statusText } from '../../shared/api/api';
import { stripMarkdownSummary } from '../../shared/ui/stripMarkdownSummary';
import { useEffect, useState } from 'react';
import { returnLinkState } from '../../shared/ui/Workbench';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { messageOf, send, usePagedResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { HistoryCleanupDialog } from '../../shared/ui/HistoryCleanupDialog';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Badge, Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { runTitle } from '../runs/runPresentation';
import { ManagementActivity, useApplicationActivity } from './ApplicationActivity';

type View = 'attention' | 'active' | 'unread' | 'all';
type RunType = 'all' | 'conversation' | 'evolution';
const rowButton = 'button button-secondary button-compact max-md:min-h-9';
function useRunReturn() {
  const location = useLocation();
  return location.pathname === '/system' ? returnLinkState(location, '返回运行记录') : undefined;
}
type ActivityRun = {
  id: string;
  parent_id: null;
  conversation_id: string | null;
  kind: string;
  task: string;
  status: string;
  user_deleted_at?: string | null;
  created_at: string;
  answer: string;
  unread: boolean;
  attention: boolean;
  result_version: number;
  attention_reasons: string[];
  child_count: number;
  href: string;
  children: { position: number; id: string; task: string; status: string; answer: string | null }[];
};
const views: [View, string][] = [
  ['active', '进行中'],
  ['attention', '需确认'],
  ['all', '全部'],
];
const reasons: Record<string, string> = {
  approval: '等待批准',
  input: '等待回答',
  unknown: '执行结果待核对',
  paused: '已暂停',
};
const kinds: Record<string, string> = {
  agent: '智能体任务',
  material: '材料解析',
  context_compaction: '上下文压缩',
  memory_classification: '记忆分类',
  research: '研发任务',
  research_start: '研发任务登记',
  conversation_fork: '会话分支',
};

function ChildSummary({ run }: { run: ActivityRun }) {
  const back = useRunReturn();
  const [open, toggle] = useState(false);
  const counts = new Map<string, number>();
  for (const child of run.children) counts.set(child.status, (counts.get(child.status) ?? 0) + 1);
  const partial = run.child_count > run.children.length;
  return (
    <div className="min-w-0 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-[11px] py-[7px] text-control">
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <Users size={14} />
          子任务协作：<strong className="text-ink tabular-nums">{run.child_count} 个子任务</strong>
          <span>
            （{partial ? '最近 ' + run.children.length + ' 项：' : ''}
            {Array.from(counts, ([state, n]) => n + ' 个' + (statusText[state] ?? state)).join(
              ' · ',
            )}
            ）
          </span>
        </span>
        <Button
          variant="secondary"
          className="max-md:min-h-9"
          compact
          aria-expanded={open}
          onClick={() => toggle(!open)}
        >
          {open ? '收起' : '展开'}子任务列表
        </Button>
      </div>
      {open && (
        <div className="mt-1.5 grid min-w-0 grid-cols-1 gap-1.5 border-l-2 border-line pl-3">
          {run.children.map((child) => (
            <div key={child.id} className="flex min-w-0 items-center gap-2 py-1">
              <span className="shrink-0 font-mono text-muted">子任务 #{child.position}</span>
              <Badge status={child.status} />
              <span className="min-w-0 flex-1 truncate" title={child.task}>
                {child.task}
              </span>
              <Link state={back} className={rowButton + ' shrink-0'} to={'/runs/' + child.id}>
                详情 ↗
              </Link>
            </div>
          ))}
          {partial && (
            <Link state={back} className={rowButton + ' justify-self-start'} to={run.href}>
              查看全部 {run.child_count} 个子任务 →
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

function RunList({
  view,
  runType,
  refreshSignal,
}: {
  view: View;
  runType: RunType;
  refreshSignal: number;
}) {
  const back = useRunReturn();
  const activity = useApplicationActivity();
  const { version } = useWorkspace();
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [seen, setSeen] = useState({
    activity: activity.change,
    workspace: version,
    signal: refreshSignal,
  });
  const [error, setError] = useState('');
  const [reading, setReading] = useState<string | null>(null);
  const changed = seen.activity !== activity.change || seen.workspace !== version;
  useEffect(() => {
    const externalRefresh = seen.signal !== refreshSignal;
    if (externalRefresh || (!expanded && changed)) {
      setSeen({ activity: activity.change, workspace: version, signal: refreshSignal });
      if (externalRefresh) setExpanded(false);
      else setRefresh((value) => value + 1);
    }
  }, [expanded, changed, activity.change, version, seen.signal, refreshSignal]);
  const rows = usePagedResource<ActivityRun>(
    `/api/activity/runs?view=${view}${runType === 'all' ? '' : `&run_type=${runType}`}`,
    refresh + refreshSignal,
    true,
  );
  function reload() {
    setExpanded(false);
    setSeen({ activity: activity.change, workspace: version, signal: refreshSignal });
    setRefresh((value) => value + 1);
    activity.refresh();
  }
  return (
    <>
      {expanded && changed && (
        <p role="status" className="mt-0 mb-3 text-[12.5px] text-muted">
          任务状态有更新，刷新后显示最新列表。
        </p>
      )}
      <ErrorBox message={error || rows.error || activity.error} />
      {view === 'attention' && <ManagementActivity />}
      <div
        className={
          rows.data.length
            ? 'divide-y divide-line overflow-hidden rounded-xl border border-line bg-white'
            : undefined
        }
      >
        {rows.data.map((run) => {
          const summary = run.answer ? stripMarkdownSummary(run.answer) : '';
          return (
            <article
              key={run.id}
              className="grid min-w-0 grid-cols-1 gap-2 px-[18px] py-[15px] max-md:px-3.5 max-md:py-[13px]"
            >
              <div className="flex items-start justify-between gap-3.5 max-md:flex-col max-md:gap-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-control">
                      {run.kind === 'evolution_review' ? '后台复盘' : (kinds[run.kind] ?? run.kind)}
                    </span>
                    <span aria-hidden="true" className="text-xs text-muted">
                      ·
                    </span>
                    <time className="text-xs text-muted tabular-nums" dateTime={run.created_at}>
                      {formatDateTime(run.created_at)}
                    </time>
                    <Badge status={run.status} />
                    {run.unread && <StatusPill tone="success">新结果</StatusPill>}
                  </div>
                  <h2 className="mt-1.5 mb-0 line-clamp-2 text-sm leading-snug font-semibold [overflow-wrap:anywhere]">
                    {runTitle(run)}
                  </h2>
                </div>
                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                  {run.unread && (
                    <Button
                      variant="secondary"
                      className="max-md:min-h-9"
                      compact
                      disabled={reading === run.id}
                      onClick={async () => {
                        setReading(run.id);
                        setError('');
                        try {
                          await send(`/api/activity/runs/${run.id}/read`, {
                            version: run.result_version,
                          });
                          reload();
                        } catch (failure) {
                          setError(messageOf(failure));
                        } finally {
                          setReading(null);
                        }
                      }}
                    >
                      标为已读
                    </Button>
                  )}

                  {run.kind === 'evolution_review' ? (
                    <Link className={rowButton} to="/memories?tab=review">
                      复盘记录 <ArrowUpRight size={13} aria-hidden="true" />
                    </Link>
                  ) : (
                    run.conversation_id && (
                      <Link className={rowButton} to={`/chat/${run.conversation_id}`}>
                        回到对话 <ArrowUpRight size={13} aria-hidden="true" />
                      </Link>
                    )
                  )}
                  <Link className={rowButton} state={back} to={'/runs/' + run.id}>
                    查看详情
                  </Link>
                </div>
              </div>
              {run.attention && (
                <p className="m-0 flex items-center gap-1.5 text-[12.5px] text-amber-800">
                  <AlertTriangle size={14} />
                  {run.attention_reasons.map((reason) => reasons[reason] ?? reason).join(' · ')}
                </p>
              )}
              {summary && (
                <p className="m-0 line-clamp-2 text-[12.5px] leading-[1.6] text-control [overflow-wrap:anywhere]">
                  {summary}
                </p>
              )}
              {run.children.length > 0 && <ChildSummary run={run} />}
            </article>
          );
        })}
      </div>
      {rows.loading && !rows.data.length && <Loading />}
      {!rows.loading && !rows.error && !rows.data.length && (
        <Empty
          title={
            runType !== 'all'
              ? '暂无匹配记录'
              : {
                  active: '当前没有进行中的任务',
                  attention: '暂无需人工确认的任务',
                  unread: '暂无新结果',
                  all: '暂无运行记录',
                }[view]
          }
        >
          {view === 'attention' && runType === 'all'
            ? '这里显示等待审批、等待回答、结果待核对或已暂停的任务。'
            : '可以切换上方筛选条件查看其他记录。'}
        </Empty>
      )}
      {rows.next && (
        <Button
          className="button-secondary mt-5"
          disabled={rows.loading}
          onClick={() => {
            setExpanded(true);
            void rows.loadMore();
          }}
        >
          加载更多运行
        </Button>
      )}
    </>
  );
}

export function ActivityRunsPage({
  embedded = false,
  refreshSignal = 0,
}: {
  embedded?: boolean;
  refreshSignal?: number;
}) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('view');
  const view: View = raw === 'unread' || raw === 'active' || raw === 'attention' ? raw : 'all';
  const { data } = useApplicationActivity();
  const { refresh } = useWorkspace();
  const kind = params.get('type');
  const runType: RunType = kind === 'conversation' || kind === 'evolution' ? kind : 'all';
  const counts = runType === 'all' ? data?.counts : undefined;
  const [cleanup, setCleanup] = useState(false);
  const [notice, setNotice] = useState('');
  function changeView(id: View) {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('view', id);
      return next;
    });
  }
  const controls = (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        className="w-44"
        aria-label="运行类型"
        value={runType}
        onValueChange={(value) => {
          const next = new URLSearchParams(params);
          if (value === 'all') next.delete('type');
          else next.set('type', value);
          if (value === 'evolution') next.set('view', 'all');
          setParams(next);
        }}
      >
        <Select.Option value="all">全部运行类型</Select.Option>
        <Select.Option value="conversation">仅对话与研发任务</Select.Option>
        <Select.Option value="evolution">仅后台复盘任务</Select.Option>
      </Select>
      <Button
        type="button"
        variant="secondary"
        className="max-md:min-h-9"
        compact
        onClick={() => setCleanup(true)}
      >
        清理旧记录
      </Button>
    </div>
  );
  const navigation = (
    <div
      role="group"
      aria-label="任务筛选"
      className="flex flex-wrap items-center gap-[3px] rounded-[9px] border border-line bg-canvas p-[3px]"
    >
      {views.map(([id, label]) => (
        <button
          type="button"
          key={id}
          className="group inline-flex min-h-[30px] cursor-pointer items-center gap-[5px] rounded-[7px] border border-transparent px-[11px] text-[12.5px] font-medium text-control tabular-nums hover:text-ink aria-pressed:border-[#cde0d8] aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:text-brand max-md:min-h-9"
          aria-label={counts ? label + ' ' + counts[id] : label}
          aria-pressed={id === view}
          onClick={() => changeView(id)}
        >
          {label}
          {counts && (
            <span
              className={
                id === 'attention' && counts[id] > 0
                  ? 'min-w-[18px] rounded-full border border-[#fde68a] bg-[#fef3c7] px-[5px] text-[11.5px] text-[#b45309]'
                  : 'text-[11.5px] text-muted group-aria-pressed:text-brand'
              }
            >
              {counts[id]}
            </span>
          )}
        </button>
      ))}
    </div>
  );
  return (
    <>
      {!embedded && <PageTitle title="运行记录" />}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        {navigation}
        {controls}
      </div>
      {view === 'unread' && <p className="text-xs text-muted">仅显示未读结果</p>}
      {notice && (
        <p className="text-xs text-brand" role="status">
          {notice}
        </p>
      )}
      <RunList key={view + runType} view={view} runType={runType} refreshSignal={refreshSignal} />
      {cleanup && (
        <HistoryCleanupDialog
          title="清理已结束的旧运行记录"
          url="/api/runs/cleanup"
          field="mode"
          scopes={[
            {
              value: 'older_than_days',
              label: '清理 30 天前已结束的运行',
              detail: '自动跳过活跃研发引用与待审核变更关联的运行',
            },
            {
              value: 'evolution_only',
              label: '仅清理已结束的后台复盘运行',
              detail: '释放后台复盘的运行详情，保留对话与研发记录',
            },
          ]}
          confirmLabel="开始安全清理"
          onClose={() => setCleanup(false)}
          onDone={(result) => {
            setCleanup(false);
            setNotice(
              `已受理 ${result.enqueued} 条运行记录清理${result.skipped_protected ? `，跳过 ${result.skipped_protected} 条受保护记录` : ''}。`,
            );
            refresh();
          }}
        />
      )}
    </>
  );
}
