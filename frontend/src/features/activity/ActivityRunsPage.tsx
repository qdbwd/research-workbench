import { Users, AlertTriangle, RefreshCw } from 'lucide-react';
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
  ['attention', '待处理'],
  ['active', '进行中'],
  ['unread', '新结果'],
  ['all', '全部'],
];
const reasons: Record<string, string> = {
  approval: '等待批准',
  input: '等待回答',
  unknown: '执行结果待核对',
  paused: '已暂停',
  recovery: '需要核对或恢复',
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
          className="button-quiet text-xs"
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
              <Link state={back} className="shrink-0 text-brand" to={'/runs/' + child.id}>
                详情 ↗
              </Link>
            </div>
          ))}
          {partial && (
            <Link state={back} className="text-brand" to={run.href}>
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
  const [seen, setSeen] = useState({ activity: activity.change, workspace: version, signal: refreshSignal });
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
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-[12.5px] text-muted">
          {expanded && changed
            ? '任务状态有更新，刷新后显示最新列表。'
            : '查看结果与批准、回答、恢复任务相互独立。'}
        </p>
        <Button compact variant="secondary" onClick={reload}>
          <RefreshCw size={14} />
          刷新任务列表
        </Button>
      </div>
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
              <div className="flex items-start justify-between gap-3 max-lg:flex-col">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <StatusPill
                      square
                      tone={run.kind.startsWith('research') ? 'success' : 'neutral'}
                    >
                      {run.kind === 'evolution_review' ? '后台复盘' : (kinds[run.kind] ?? run.kind)}
                    </StatusPill>
                    <time className="text-xs text-muted tabular-nums" dateTime={run.created_at}>
                      {new Date(run.created_at).toLocaleString('zh-CN')}
                    </time>
                    <Badge status={run.status} />
                    {run.unread && <StatusPill tone="success">新结果</StatusPill>}
                  </div>
                  <h2 className="mt-1.5 mb-0 line-clamp-2 text-sm leading-snug font-semibold [overflow-wrap:anywhere]">
                    {runTitle(run)}
                  </h2>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {run.unread && (
                    <Button
                      className="button-quiet"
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
                      复盘记录 <span aria-hidden="true">↗</span>
                    </Link>
                  ) : (
                    run.conversation_id && (
                      <Link className={rowButton} to={`/chat/${run.conversation_id}`}>
                        回到对话 <span aria-hidden="true">↗</span>
                      </Link>
                    )
                  )}
                  <Link
                    className={rowButton}
                    state={back}
                    to={
                      run.kind === 'evolution_review' ? `/runs/${run.id}?tab=diagnostics` : run.href
                    }
                  >
                    {run.kind === 'evolution_review'
                      ? '深度诊断'
                      : run.attention
                        ? '查看并处理 →'
                        : '查看任务详情'}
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
            runType === 'all' ? `暂无${views.find(([id]) => id === view)?.[1]}任务` : '暂无匹配记录'
          }
        >
          可以通过上方分类查看其他任务。{view === 'attention' && '已读不会隐藏仍需处理的事项。'}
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
  const view: View = views.some(([id]) => id === raw) ? (raw as View) : 'attention';
  const { data } = useApplicationActivity();
  const { refresh } = useWorkspace();
  const kind = params.get('type');
  const runType: RunType = kind === 'conversation' || kind === 'evolution' ? kind : 'all';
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
          if (value==='all') next.delete('type'); else next.set('type',value);
          if (value==='evolution') next.set('view','all');setParams(next);
        }}
      >
        <Select.Option value="all">全部运行类型</Select.Option>
        <Select.Option value="conversation">仅对话与研发任务</Select.Option>
        <Select.Option value="evolution">仅后台复盘任务</Select.Option>
      </Select>
      <small className="text-muted">分类数字为全部类型；列表按当前筛选显示。</small>
      <Button
        type="button"
        variant="danger"
        className="max-md:min-h-9"
        compact
        onClick={() => setCleanup(true)}
      >
        清理已结束旧记录
      </Button>
    </div>
  );
  const navigation = (
    <nav
      className={
        embedded
          ? 'flex flex-wrap gap-0.5 rounded-lg border border-line bg-canvas p-0.5'
          : 'mb-4 flex gap-5 overflow-x-auto border-b border-line max-md:gap-3'
      }
      aria-label="任务分类"
    >
      {views.map(([id, label]) => (
        <button
          type="button"
          key={id}
          className={
            embedded
              ? 'group button button-compact button-secondary min-h-8 tabular-nums aria-pressed:border-[#cde0d8] aria-pressed:bg-[#eef5f2] aria-pressed:font-semibold aria-pressed:text-brand max-md:min-h-9'
              : 'group inline-flex min-h-[38px] shrink-0 items-center gap-1.5 border-b-2 border-transparent px-0.5 py-2 text-[13.5px] font-medium text-muted hover:text-ink aria-pressed:border-brand aria-pressed:font-semibold aria-pressed:text-brand'
          }
          aria-label={data ? label + ' ' + data.counts[id] : label}
          aria-pressed={id === view}
          onClick={() => changeView(id)}
        >
          {label}
          {data &&
            (embedded ? (
              <span>{data.counts[id]}</span>
            ) : (
              <span className="rounded-full border border-line bg-canvas px-1.5 text-[11px] leading-normal font-medium tabular-nums group-aria-pressed:border-[#cde0d8] group-aria-pressed:bg-[#eef5f2]">
                {data.counts[id]}
              </span>
            ))}
        </button>
      ))}
    </nav>
  );
  return (
    <>
      {embedded ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          {navigation}
          {controls}
        </div>
      ) : (
        <>
          <PageTitle title="运行记录">{controls}</PageTitle>
          {navigation}
        </>
      )}
      <p className="mt-0 mb-4 text-[13px] text-muted">
        列表展示纯文本摘要与子任务状态概览。完整正文、子任务指令与深度诊断请查看「任务详情」。
      </p>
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
