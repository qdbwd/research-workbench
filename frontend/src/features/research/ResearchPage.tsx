import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  GitBranch,
  MessageSquare,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, api, messageOf, send, usePagedResource, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { BackLink, returnLinkState, WorkbenchHeading, WorkbenchPanel } from '../../shared/ui/Workbench';
import { ResearchBrief } from './ResearchBrief';
import { ResearchBriefEditor } from './ResearchBriefEditor';
import { ResearchCommits } from './ResearchCommits';
import { ResearchControls } from './ResearchControls';
import { EmbeddedResearchDeliveries } from './ResearchDeliveries';
import { EmbeddedResearchExperiments } from './ResearchExperimentsPage';
import { ResearchFocus } from './ResearchFocus';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { ResearchConversationControl } from './ResearchConversation';
import {
  displayResearchTitle,
  isNewerResearchTask,
  researchApi,
  researchPath,
  researchPhases,
  researchStatuses,
  revisionSuffix,
} from './api';
import type { ResearchPhase, ResearchRevision, ResearchSummary, ResearchTask } from './api';

export type ResearchTab = 'brief' | 'map' | 'experiments' | 'commits' | 'deliveries';

const WORKBENCH_TABS: readonly { id: ResearchTab; label: string }[] = [
  { id: 'brief', label: '简报与方法' },
  { id: 'map', label: '研究地图' },
  { id: 'experiments', label: '独立实验' },
  { id: 'commits', label: '分支与提交' },
  { id: 'deliveries', label: '研发成果' },
];

const formatDate = (date: string) =>
  new Date(date).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

function statusBadgeClass(status: string) {
  if (status === 'open') return 'bg-[#eef5f2] text-brand border-[#cde0d8]';
  if (status === 'awaiting_acceptance' || status === 'paused') {
    return 'bg-[#fef3c7] text-[#b45309] border-[#fde68a]';
  }
  if (status === 'completed') return 'bg-[#e3f1e8] text-[#185940] border-[#b9d8c0]';
  return 'bg-canvas text-control border-line';
}

export function ResearchList() {
  const location = useLocation();
  const [version, setVersion] = useState(0);
  const [deleting, setDeleting] = useState<ResearchSummary | null>(null);
  const [notice, setNotice] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'acceptance' | 'done'>('all');
  const [query, setQuery] = useState('');
  const collection = usePagedResource<ResearchSummary>('/api/research-tasks', version);

  function refresh() {
    setDeleting(null);
    setVersion((previous) => previous + 1);
  }

  const counts = {
    all: collection.data.length,
    active: collection.data.filter((t) => ['open', 'paused'].includes(t.status)).length,
    acceptance: collection.data.filter((t) => t.status === 'awaiting_acceptance').length,
    done: collection.data.filter((t) => ['completed', 'closed'].includes(t.status)).length,
  };

  const filtered = collection.data.filter((task) => {
    if (statusFilter === 'active' && !['open', 'paused'].includes(task.status)) return false;
    if (statusFilter === 'acceptance' && task.status !== 'awaiting_acceptance') return false;
    if (statusFilter === 'done' && !['completed', 'closed'].includes(task.status)) return false;
    if (query.trim() && !task.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) {
      return false;
    }
    return true;
  });

  const returnToList = returnLinkState(location, '返回研发工作台');

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="m-0 text-2xl font-semibold tracking-tight text-ink">研发工作台</h1>
          <p className="mt-1.5 mb-0 text-sm text-muted">
            管理深度调研任务的简报、研究地图、独立实验、分支提交与验收成果。
          </p>
        </div>
        <Link to="/?draft=new" className="button rounded-full text-xs">
          <Plus size={15} aria-hidden="true" /> 在新对话启动研发
        </Link>
      </div>

      <ErrorBox message={collection.error} />
      {notice && (
        <p className="mb-4 rounded-xl bg-[#eef5f2] px-3.5 py-2 text-xs text-brand" role="status">
          {notice}
        </p>
      )}

      {collection.data.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="按状态筛选研发任务">
            {(
              [
                ['all', `全部 (${counts.all})`],
                ['active', `进行中 (${counts.active})`],
                ['acceptance', `待验收 (${counts.acceptance})`],
                ['done', `已结束 (${counts.done})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={statusFilter === id}
                onClick={() => setStatusFilter(id)}
                className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  statusFilter === id
                    ? 'border-[#cde0d8] bg-[#eef5f2] text-brand'
                    : 'border-line bg-white text-control hover:bg-canvas'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="relative w-60 max-sm:w-full">
            <input
              type="search"
              aria-label="搜索研发任务"
              placeholder="搜索研发任务标题或目标…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="rounded-full bg-white py-1.5 pr-8 pl-3.5 text-xs"
            />
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
          </div>
        </div>
      )}

      {collection.loading && !collection.data.length && <Loading />}
      {!collection.loading && !collection.error && collection.data.length === 0 && (
        <Empty title="暂无研发任务">
          <Link to="/conversations">打开会话启用研发</Link>
        </Empty>
      )}

      {collection.data.length > 0 && filtered.length === 0 && (
        <Empty title="没有匹配的研发任务">试试更换筛选状态或搜索关键词。</Empty>
      )}

      {filtered.length > 0 && (
        <div className="grid gap-3">
          {filtered.map((task) => {
            const shortTitle = displayResearchTitle(task.title, 44);
            const hasLongGoal = task.title.trim().length > shortTitle.length + 2;
            return (
              <article
                key={task.id}
                className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-line bg-white px-5 py-4 transition-all hover:border-[#c5d6cf] hover:shadow-[0_3px_12px_rgba(15,23,42,0.05)]"
              >
                <Link
                  to={researchPath(task.id)}
                  state={returnToList}
                  className="min-w-0 flex-1 text-ink hover:no-underline"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="m-0 text-[15.5px] font-semibold text-ink [overflow-wrap:anywhere]">
                      {shortTitle}
                    </h2>
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusBadgeClass(task.status)}`}
                    >
                      {researchStatuses[task.status] ?? task.status}
                    </span>
                  </div>
                  {hasLongGoal && (
                    <p className="mt-1.5 mb-0 line-clamp-2 text-xs leading-relaxed text-muted">
                      {task.title}
                    </p>
                  )}
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-muted">
                    <span>创建于 {formatDate(task.created_at)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-0.5 font-medium text-brand">
                      进入工作台 <ChevronRight size={13} aria-hidden="true" />
                    </span>
                  </div>
                </Link>

                <div className="flex shrink-0 items-center gap-1.5">
                  {task.home_conversation_id && (
                    <Link
                      to={`/chat/${encodeURIComponent(task.home_conversation_id)}`}
                      className="button button-secondary rounded-full text-xs"
                    >
                      <MessageSquare size={13} aria-hidden="true" /> 关联会话
                    </Link>
                  )}
                  <Button
                    type="button"
                    className="button-quiet rounded-full p-2 text-danger"
                    aria-label={`删除研发任务：${task.title}`}
                    onClick={() => setDeleting(task)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {collection.next && (
        <Button
          className="button-secondary mt-4 rounded-full"
          disabled={collection.loading}
          onClick={() => void collection.loadMore()}
        >
          加载更多任务
        </Button>
      )}
      {deleting && (
        <DeleteResearchDialog
          task={deleting}
          onClose={() => setDeleting(null)}
          onRefresh={refresh}
          onDeleted={() => {
            setNotice('研发任务已删除。');
            refresh();
          }}
        />
      )}
    </div>
  );
}

function DeleteResearchDialog({
  task,
  onClose,
  onRefresh,
  onDeleted,
}: {
  task: ResearchSummary;
  onClose: () => void;
  onRefresh: () => void;
  onDeleted: () => void;
}) {
  // 网络失败时保留同一命令编号，重试只查询或完成原删除。
  const operation = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  async function confirm() {
    operation.current ??= crypto.randomUUID();
    setBusy(true);
    setError('');
    try {
      await send(`${researchApi(task.id)}/delete`, {
        operation_id: operation.current,
        expected_control_version: task.control_version,
      });
      onDeleted();
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && failure.code === 'control_conflict');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="删除研发任务？"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button
            type="button"
            className="button-secondary rounded-full"
            disabled={busy}
            onClick={onClose}
          >
            返回
          </Button>
          {stale ? (
            <Button type="button" className="button-secondary rounded-full" onClick={onRefresh}>
              刷新任务列表
            </Button>
          ) : (
            <Button
              type="button"
              className="button-secondary rounded-full text-danger"
              disabled={busy}
              onClick={() => void confirm()}
            >
              {busy ? '正在删除…' : error ? '重试删除' : '删除任务'}
            </Button>
          )}
        </>
      }
    >
      <p>
        「{displayResearchTitle(task.title, 44)}」会从工作台移除，并解除它与会话的绑定。仍被引用的固定版本会保留。
      </p>
      <p>原会话、聊天消息、原始材料和已发布知识会保留。</p>
      <ErrorBox message={error} />
    </Dialog>
  );
}

function resolveTab(raw: string | null, fallback: ResearchTab): ResearchTab {
  if (raw && WORKBENCH_TABS.some((item) => item.id === raw)) {
    return raw as ResearchTab;
  }
  return fallback;
}

function CurrentResearch({
  loaded,
  defaultTab = 'brief',
  onRefresh,
}: {
  loaded: ResearchTask;
  defaultTab?: ResearchTab;
  onRefresh: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [observed, setObserved] = useState<ResearchTask | null>(null);
  const [editing, setEditing] = useState(false);
  const [adjusting, setAdjusting] = useState<ResearchPhase | null>(null);
  const [confirmation, setConfirmation] = useState(false);
  const [draftSubmitting, setDraftSubmitting] = useState(false);
  const [draftRun, setDraftRun] = useState<string | null>(null);
  const draftRequest = useRef<string | null>(null);
  const draftBusy = draftSubmitting || draftRun !== null;
  const [draftNotice, setDraftNotice] = useState('');
  const [draftError, setDraftError] = useState('');

  // 丢失旧响应后重放可能返回较早的回执；当前页仍以已知的最新修订为准。
  const task = observed && isNewerResearchTask(observed, loaded) ? observed : loaded;
  const activeTab = resolveTab(params.get('tab'), params.has('delivery') ? 'deliveries' : defaultTab);
  const workbench = task.workbench ?? loaded.workbench;
  const git = workbench?.git;
  const counts = workbench?.counts;
  const latest = workbench?.latest_delivery;
  const phases = Object.keys(researchPhases) as ResearchPhase[];
  const stage = phases.indexOf(task.head.state.phase);
  const stageDescriptions = [
    '对齐目标、约束与验收标准',
    '拆解子议题、先宽后深与沉证据',
    '交叉核对正反证据、边界与实验',
    '查漏补缺、结构化结论与固定交付',
  ];
  const endpoint = researchApi(task.id) + revisionSuffix(task.write_branch_id ?? task.main_branch_id);

  function remember(snapshot: ResearchTask) {
    setObserved((prior) => (prior && isNewerResearchTask(prior, snapshot) ? prior : snapshot));
  }

  function selectTab(tab: ResearchTab) {
    setEditing(false);
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (tab === 'brief') next.delete('tab');
        else next.set('tab', tab);
        next.delete('action');
        if (tab !== 'deliveries') next.delete('delivery');
        if (tab !== 'map') ['node', 'revision', 'before', 'after', 'diff'].forEach((key) => next.delete(key));
        return next;
      },
      { replace: true, state: location.state },
    );
  }

  useEffect(() => {
    if (!draftRun) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function check() {
      try {
        const run = await api<{ status: string; stop_reason?: string }>(
          '/api/runs/' + encodeURIComponent(draftRun!), { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (['completed', 'failed', 'cancelled', 'interrupted', 'budget_exhausted'].includes(run.status)) {
          setDraftRun(null);
          setDraftNotice(run.status === 'completed' ? '助手已完成本轮补全。' : '');
          if (run.status !== 'completed') setDraftError(run.stop_reason || '本轮补全未完成。');
          onRefresh();
          return;
        }
        if (['waiting_input', 'paused'].includes(run.status)) {
          setDraftNotice('助手正在等待操作，可前往对话查看。');
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setDraftError(messageOf(failure));
        if (failure instanceof ApiError && failure.status < 500) {
          setDraftRun(null);
          return;
        }
      }
      timer = window.setTimeout(() => void check(), 1800);
    }
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [draftRun, onRefresh]);

  async function requestAutoDraftBrief() {
    if (!task.home_conversation_id || draftBusy) return;
    setDraftSubmitting(true);
    setDraftError('');
    setDraftNotice('');
    draftRequest.current ??= crypto.randomUUID();
    try {
      const run = await send<{ id: string }>(`/api/conversations/${encodeURIComponent(task.home_conversation_id)}/messages`, {
        content: '请根据当前目标与固定材料，调用 set_research_focus 补全简报的空白字段。保留已填写内容与用户锁定的阶段，完成后给出简要说明。',
        request_key: draftRequest.current,
      });
      setDraftRun(run.id);
      draftRequest.current = null;
    } catch (failure) {
      if (failure instanceof ApiError && failure.status < 500) draftRequest.current = null;
      setDraftError(messageOf(failure));
    } finally {
      setDraftSubmitting(false);
    }
  }

  const chat = task.home_conversation_id ? '/chat/' + encodeURIComponent(task.home_conversation_id) : null;
  const commitLabel = git?.latest_commit_short_hash ? `#${git.latest_commit_short_hash}` : '未封存';
  const changes = git?.uncommitted_total ?? 0;
  const cleanWorktree = Boolean(counts?.commits_total && changes === 0);
  const tabBadges = {
    brief: null, map: counts?.map_nodes, experiments: counts?.experiments_total,
    commits: git?.latest_commit_short_hash ? commitLabel : null,
    deliveries: counts?.deliveries_pending ? `${counts.deliveries_pending} 待验收` : counts?.deliveries_total,
  };
  const permit = workbench?.autonomy;
  const autonomy = permit?.status;
  const activeBudget = autonomy === 'active' && permit?.budgets && permit.usage
    ? ' · ' + permit.usage.model_requests + '/' + permit.budgets.model_requests + ' 请求 · 剩余 '
      + Math.max(0, Math.ceil((permit.budgets.active_seconds - permit.usage.active_ms / 1000) / 60)) + ' 分钟'
    : '';
  const permitTone = autonomy === 'active' ? 'border-[#cde0d8] bg-[#eef5f2] text-brand'
    : autonomy === 'revoked' ? 'border-line bg-canvas text-control'
      : 'border-[#fde68a] bg-[#fef3c7] text-[#b45309]';
  const permitText: Record<string, string> = {
    active: '自主推进运行中', paused: '自主推进已暂停', recovery_required: '等待恢复',
    exhausted: '自主推进额度已用完', revoked: '自主授权已结束',
  };

  return (
    <div className="mx-auto max-w-6xl">
      <header className="mb-4 grid gap-3.5 rounded-2xl border border-line bg-white p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <BackLink to="/research" className="button-compact rounded-full">返回研发工作台</BackLink>
              <span role="status" className={`rounded-full border px-2.5 py-0.5 font-medium ${statusBadgeClass(task.status)}`}>
                {task.status === 'open' ? '进行中' : researchStatuses[task.status] ?? task.status}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-0.5 font-mono text-control">
                <GitBranch size={12} aria-hidden="true" /> {git?.branch_name ?? task.write_branch_name ?? 'main'} · {commitLabel}
                {changes > 0 ? ` + ${changes} 处未提交变更` : ''}
              </span>
              {confirmation && <span role="status" className="font-medium text-brand">简报已保存</span>}
            </div>
          </div>
          <div className="relative flex flex-wrap items-center gap-2 max-md:w-full">
            {autonomy && <span className={'inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium ' + permitTone}>
              <span className={'size-2 rounded-full bg-current ' + (autonomy === 'active' ? 'animate-pulse motion-reduce:animate-none' : '')} />
              {(permitText[autonomy] ?? autonomy) + activeBudget}
            </span>}
            <ResearchConversationControl task={task} onRefresh={onRefresh}
              onChanged={(snapshot) => { remember(snapshot); onRefresh(); }} />
            {task.status === 'open' && <Button className="button-secondary button-compact text-xs text-brand" onClick={() => setAdjusting(task.head.state.phase)}>
              阶段纠偏与任务偏好
            </Button>}
            {!editing && <ResearchControls task={task} onChanged={(snapshot) => { remember(snapshot); onRefresh(); }} />}
          </div>
        </div>
        <h1 className="m-0 text-[17px] font-semibold text-ink [overflow-wrap:anywhere]">{task.title}</h1>

        {task.status === 'completed' && latest?.status === 'accepted' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-4 py-3 text-xs text-brand">
            <span><strong>✓ 本轮研发已验收完成</strong> · 已封存里程碑 {commitLabel}</span>
            <div className="flex flex-wrap gap-2">
              {latest.knowledge_draft_id
                ? <Link to={'/knowledge/reviews/' + encodeURIComponent(latest.knowledge_draft_id)} className="button button-secondary text-xs">前往审阅草稿 ↗</Link>
                : <Link to={`?tab=deliveries&delivery=${latest.id}&action=draft`} className="button button-secondary text-xs">✦ 转为知识库草稿</Link>}
              <Link to={`?tab=deliveries&delivery=${latest.id}&action=restart`} className="button text-xs">基于 {commitLabel} 开启新一轮研发</Link>
            </div>
          </div>
        )}
        <section className="grid gap-3 rounded-xl border border-line bg-canvas p-4" aria-label="研发阶段进展">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <strong>研发阶段进展</strong>
              <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 font-semibold text-brand">
                {task.head.state.phase_pinned ? '阶段已锁定' : '自动推进'}
              </span>
              <span className="text-muted">助手根据证据收敛情况推进阶段</span>
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-4">
            {phases.map((phase, index) => {
              const current = index === stage;
              return <button type="button" key={phase} aria-current={current ? 'step' : undefined}
                disabled={task.status !== 'open'} onClick={() => setAdjusting(phase)}
                className={`rounded-xl border px-3.5 py-2.5 text-left enabled:cursor-pointer enabled:hover:border-brand ${current
                  ? 'border-brand bg-[#eef5f2] text-brand ring-1 ring-brand' : 'border-line bg-white text-control'}`}>
                <span className="flex flex-wrap items-center justify-between gap-x-2 text-xs font-semibold">
                  <span>{index + 1}. {researchPhases[phase]}</span>
                  <span className={current || index < stage ? 'text-brand' : 'text-muted'}>
                    {current ? '当前阶段' : index < stage ? '✓ 已完成' : '待进入'}
                  </span>
                </span>
                <span className="mt-0.5 block text-[11.5px] text-muted">{stageDescriptions[index]}</span>
              </button>;
            })}
          </div>
        </section>
      </header>

      <ErrorBox message={draftError} />

      {/* 同页 5-Tab 切换栏：无需来回页面跳转 */}
      <nav
        aria-label="研发工作台视图"
        role="tablist"
        className="mb-5 flex items-center gap-1 overflow-x-auto border-b border-line"
      >
        {WORKBENCH_TABS.map(({ id, label }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(id)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-sm text-control whitespace-nowrap transition-colors hover:text-ink aria-selected:border-brand aria-selected:font-semibold aria-selected:text-brand"
            >
              {label}
              {tabBadges[id] != null && <span className={id === 'deliveries' && counts?.deliveries_pending
                ? 'rounded-full bg-[#b45309] px-1.5 py-0.5 text-[10.5px] text-white'
                : 'rounded-full border border-line bg-canvas px-1.5 py-0.5 text-[10.5px] text-control'}>
                {tabBadges[id]}
              </span>}
            </button>
          );
        })}
      </nav>

      {/* Tab 1: 简报与方法 */}
      {activeTab === 'brief' && (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
          {editing ? (
            <ResearchBriefEditor
              initial={task}
              endpoint={endpoint}
              onCancel={() => setEditing(false)}
              onObserved={remember}
              onSaved={(response) => {
                remember(response);
                setConfirmation(true);
                setEditing(false);
                onRefresh();
              }}
            />
          ) : (
            <ResearchBrief
              brief={task.head.state.brief}
              onEdit={
                task.status === 'open'
                  ? () => {
                      setEditing(true);
                      setConfirmation(false);
                    }
                  : undefined
              }
              onAutoDraft={
                task.status === 'open' && task.home_conversation_id
                  ? () => void requestAutoDraftBrief()
                  : undefined
              }
              autoDraftBusy={draftBusy}
              autoDraftNotice={draftNotice}
              autoDraftChat={chat}
            />
          )}

          <aside className="grid gap-4">
            <WorkbenchPanel title="工作区与提交状态">
              <p className="m-0 text-xs text-control">{git?.latest_commit_message ?? '尚无正式提交'}</p>
              <p className="my-2 text-xs text-muted">
                {cleanWorktree ? '工作区干净' : changes ? `${changes} 处未提交变更` : '待首次封存'}
              </p>
              <div className="flex flex-wrap gap-2">
                <Link to="?tab=commits" className="button button-secondary button-compact text-xs">查看工作区变更</Link>
                {cleanWorktree ? <Button compact disabled>封存快照</Button>
                  : <Link to="?tab=commits&action=save" className="button button-compact text-xs">封存快照</Link>}
              </div>
            </WorkbenchPanel>
            <WorkbenchPanel title={`固定锚定资料（${task.head.state.material_refs?.length ?? 0} 份）`}>
              <div className="grid gap-2">
                {task.head.state.material_refs?.map((material) =>
                  <Link key={material.source_version_id}
                    className="button button-secondary justify-start text-left text-xs [overflow-wrap:anywhere]"
                    to={`/sources/${material.source_id}?version=${material.source_version_id}`}>
                    {material.title}
                  </Link>)}
                {!task.head.state.material_refs?.length && <p className="m-0 text-xs text-muted">暂无固定资料。</p>}
              </div>
            </WorkbenchPanel>
          </aside>
        </div>
      )}

      {/* Tab 2: 研究地图 */}
      {activeTab === 'map' && <EmbeddedResearchMap taskId={task.id} workbenchQuery={params} onWorkbenchQuery={(next) =>
        setParams({ tab: 'map', ...next }, { replace: true, state: location.state })} onChanged={onRefresh} />}

      {/* Tab 3: 独立实验 */}
      {activeTab === 'experiments' && <EmbeddedResearchExperiments taskId={task.id} />}

      {/* Tab 4: 分支与提交 */}
      {activeTab === 'commits' && (
        <ResearchCommits
          key={task.id + (params.get('action') ?? '')}
          task={task}
          startSave={params.get('action') === 'save'}
          onRefresh={onRefresh}
          onChanged={(next) => {
            remember(next);
            onRefresh();
          }}
        />
      )}

      {/* Tab 5: 研发成果 */}
      {activeTab === 'deliveries' && (
        <EmbeddedResearchDeliveries
          key={task.id}
          task={task}
          onRefresh={onRefresh}
          onChanged={(next) => {
            remember(next);
            onRefresh();
          }}
        />
      )}

      {adjusting && (
        <ResearchFocus
          task={{ ...task, workbench }}
          initialPhase={adjusting}
          onClose={() => setAdjusting(null)}
          onRefresh={() => {
            setAdjusting(null);
            onRefresh();
          }}
          onSaved={(snapshot) => {
            remember(snapshot);
            setAdjusting(null);
            onRefresh();
          }}
        />
      )}
    </div>
  );
}

function FixedRevision({
  taskId,
  branchId,
  revisionId,
}: {
  taskId: string;
  branchId: string;
  revisionId: string;
}) {
  const revision = useResource<ResearchRevision>(
    researchApi(taskId) + revisionSuffix(branchId) + `/${encodeURIComponent(revisionId)}`,
  );
  return (
    <div className="mx-auto max-w-4xl">
      <BackLink to={revision.data?.task_removed ? '/research' : researchPath(taskId)}>
        {revision.data?.task_removed ? '返回研发工作台' : '返回研发简报'}
      </BackLink>
      <ErrorBox message={revision.error} />
      {revision.loading && <Loading />}
      {revision.data && (
        <>
          <WorkbenchHeading
            eyebrow="版本历史"
            title={`固定修订 ${revision.data.number}`}
            description={`${revision.data.reason} · ${formatDate(revision.data.created_at)}`}
          />
          <ResearchBrief
            brief={revision.data.state.brief}
            materials={revision.data.state.material_refs}
          />
        </>
      )}
    </div>
  );
}

export function ResearchPage({ defaultTab = 'brief' }: { defaultTab?: ResearchTab } = {}) {
  const { taskId, branchId, revisionId } = useParams();
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  const task = useResource<ResearchTask>(
    taskId && !revisionId ? researchApi(taskId) : null,
    reload,
  );
  const permitStatus = task.data?.workbench?.autonomy?.status;
  useEffect(() => {
    if (permitStatus !== 'active') return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [permitStatus, refresh]);
  if (taskId && branchId && revisionId) {
    return <FixedRevision taskId={taskId} branchId={branchId} revisionId={revisionId} />;
  }
  return (
    <>
      {task.data && (
        <CurrentResearch
          key={task.data.id}
          loaded={task.data}
          defaultTab={defaultTab}
          onRefresh={refresh}
        />
      )}
      {task.error && (
        <div className="mx-auto max-w-4xl">
          {!task.data && <BackLink to="/research">返回研发工作台</BackLink>}
          <ErrorBox message={task.error} />
          <Button
            className="button-secondary rounded-full"
            onClick={() => setReload((v) => v + 1)}
          >
            重新读取简报
          </Button>
        </div>
      )}
      {task.loading && !task.data && <Loading />}
    </>
  );
}
