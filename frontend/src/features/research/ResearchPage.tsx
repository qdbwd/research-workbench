import { isCompanionWindow } from '../../shared/companion/bridge';
import { useWorkspace } from '../../shared/state/workspace';
import { planLabel, statusLabels, usePilot, useAutopilotUpdates } from './autopilotApi';
import { profileNames } from './PlanPreferences';
import { useExperimentStream, useExperimentUpdates } from './experimentApi';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  LockKeyhole,
  MessageSquare,
  Pencil,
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
import { ResearchCommits, type ResearchBranch } from './ResearchCommits';
import { ResearchControls } from './ResearchControls';
import { EmbeddedResearchDeliveries } from './ResearchDeliveries';
import { EmbeddedResearchExperiments } from './ResearchExperimentsPage';
import { DefaultPrompts, ResearchFocus } from './ResearchFocus';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { planBaselineLabel, ResearchFixedDocuments, ResearchZipLink } from './ResearchDocuments';
import { ResearchConversationControl } from './ResearchConversation';
import {
  displayResearchTitle,
  isNewerResearchTask,
  renameResearchBranch,
  researchApi,
  researchPath,
  researchPhases,
  researchStatuses,
  resolveBranchConversation,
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
  if (status === 'completed') return 'bg-[#eef5f2] text-[#185940] border-[#b9d8c0]';
  return 'bg-canvas text-control border-line';
}

export function ResearchList() {
  const location = useLocation();
  const [version, setVersion] = useState(0);
  const [deleting, setDeleting] = useState<ResearchSummary | null>(null);
  const [notice, setNotice] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'acceptance' | 'done'>('all');
  const [query, setQuery] = useState('');
  const workspace = useWorkspace();
  const collection = usePagedResource<ResearchSummary>('/api/research-tasks', version + (isCompanionWindow() ? workspace.version : 0));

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
        <div className="flex flex-wrap items-center gap-2">
          <DefaultPrompts onNotice={setNotice} />
          <Link to="/?draft=new" className="button button-compact rounded-full text-xs">
            <Plus size={15} aria-hidden="true" /> 在新对话启动研发
          </Link>
        </div>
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
          <div className="relative w-60 max-md:w-full">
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
          <Link to="/?search=1">打开会话启用研发</Link>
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
            if (isCompanionWindow()) workspace.refresh();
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

function RenameBranchDialog({
  taskId,
  branch,
  onClose,
  onRenamed,
}: {
  taskId: string;
  branch: ResearchBranch;
  onClose: () => void;
  onRenamed: () => void;
}) {
  const [name, setName] = useState(branch.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<{ name: string; id: string } | null>(null);
  const trimmed = name.trim();
  const disabled = busy || !trimmed || trimmed === branch.name;

  async function save() {
    if (disabled) return;
    if (operation.current?.name !== trimmed) {
      operation.current = { name: trimmed, id: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      await renameResearchBranch(taskId, branch.id, operation.current.id, trimmed);
      onRenamed();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="重命名分支"
      size="narrow"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" disabled={disabled} onClick={() => void save()}>
            {busy ? '正在保存…' : '保存名称'}
          </Button>
        </>
      }
    >
      <label className="m-0 grid gap-1.5 text-xs font-semibold text-ink">
        新分支名称（同任务下不可重名，不中断运行中的会话）
        <input
          type="text"
          aria-label="新分支名称"
          value={name}
          maxLength={100}
          autoFocus
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !disabled) {
              event.preventDefault();
              void save();
            }
          }}
        />
      </label>
      <ErrorBox message={error} />
    </Dialog>
  );
}

function CurrentResearch({
  loaded,
  refreshing,
  defaultTab = 'brief',
  onDeleted,
  onRefresh,
}: {
  loaded: ResearchTask;
  refreshing: boolean;
  defaultTab?: ResearchTab;
  onDeleted: (name: string) => void;
  onRefresh: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const workspaceVersion = useWorkspace().version;
  const [observed, setObserved] = useState<ResearchTask | null>(null);
  const [adjusting, setAdjusting] = useState<ResearchPhase | null>(null);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchesRevision, bumpBranches] = useState(0);
  const onMapChanged = useCallback(() => {
    // 绑定冲突也需要重新读取分支，即使任务回读的控制版本没有变化。
    bumpBranches(version => version + 1);
    onRefresh();
  }, [onRefresh]);
  const [renamingBranch, setRenamingBranch] = useState<ResearchBranch | null>(null);
  const [draftSubmitting, setDraftSubmitting] = useState(false);
  const [draftRun, setDraftRun] = useState<string | null>(null);
  const draftRequest = useRef<string | null>(null);
  const branchMenuRef = useRef<HTMLDivElement>(null);
  const branchTriggerRef = useRef<HTMLButtonElement>(null);
  const switchingBranch = useRef<string | null>(null);
  const [pendingBranch,setPendingBranch] = useState<string | null>(null);
  useEffect(()=>{
    if(switchingBranch.current===params.get('branch'))switchingBranch.current=null;
    if(pendingBranch && pendingBranch===params.get('branch'))setPendingBranch(null);
  },[params,pendingBranch]);
  const draftBusy = draftSubmitting || draftRun !== null;
  const [settingsNotice, setSettingsNotice] = useState('');
  const [draftNotice, setDraftNotice] = useState('');
  const [draftError, setDraftError] = useState('');

  // 丢失旧响应后重放可能返回较早的回执；仅同分支按版本号比较，防止切换分支串态。
  const task = observed && isNewerResearchTask(observed, loaded) ? observed : loaded;
  const viewedBranchId = task.viewed_branch_id ?? task.head.branch_id ?? task.write_branch_id ?? task.main_branch_id;
  const requestedBranch=params.get('branch');
  // 路由更新可能延后提交（例如删除当前分支后目录先刷新）。
  // 从选择新分支的意图开始，就停止旧分支推进读取，而不等 URL 改变。
  const targetBranch=pendingBranch ?? requestedBranch;
  const pilotBranch=refreshing || (targetBranch && targetBranch!==viewedBranchId) ? undefined : viewedBranchId;
  const pilot=usePilot(task.id,pilotBranch,task.head.id+':'+workspaceVersion);
  useAutopilotUpdates(task.id, pilotBranch, isCompanionWindow() ? undefined : onRefresh);
  const ps=pilot.data?.plan_status??task.head.state.plan_status,ap=pilot.data?.active_session;
  const awaitingPlan = ps === 'planning' || ps === 'revision_pending';
  const ver = Math.max(pilot.data?.plan_version ?? 0, task.head.state.plan_version ?? 0);
  const hasPlan = Boolean(pilot.data?.plan_md_present || (pilot.data?.plan_version ?? 0) > 0 || task.head.state.plan_md?.trim());
  const planState = !awaitingPlan && ap ? statusLabels[ap.status] ?? '等待核对' : planLabel(ps, hasPlan);
  const planBaseline = planBaselineLabel(ps, ver, hasPlan || Boolean(task.workbench?.documents?.plan_md?.trim()));
  const viewedBranchName = task.viewed_branch_name ?? task.workbench?.git.branch_name ?? task.write_branch_name ?? 'main';
  const viewedBranchArchived = Boolean(task.viewed_branch_archived);
  const isMainBranch = viewedBranchId === task.main_branch_id;
  const isReadonly = viewedBranchArchived || task.status !== 'open';
  const activeTab = resolveTab(params.get('tab'), params.has('delivery') ? 'deliveries' : defaultTab);
  const workbench = task.workbench ?? loaded.workbench;
  const git = workbench?.git;
  const counts = workbench?.counts;
  const latest = workbench?.latest_delivery;
  const branches = useResource<{ control_version: number; items: ResearchBranch[] }>(
    `${researchApi(task.id)}/branches`,
    `${task.control_version}:${task.write_version ?? 1}:${task.head.id}:${viewedBranchName}:${branchesRevision}:${isCompanionWindow() ? workspaceVersion : 0}`,
  );
  const branchItems = branches.data?.items ?? [];
  const currentBranchMeta = branchItems.find((item) => item.id === viewedBranchId);
  const phases = Object.keys(researchPhases) as ResearchPhase[];
  const stage = phases.indexOf(task.head.state.phase);
  const stageDescriptions = [
    '对齐目标、约束与验收标准',
    '拆解子议题、先宽后深与沉证据',
    '交叉核对正反证据、边界与实验',
    '查漏补缺、结构化结论与固定交付',
  ];

  useEffect(() => {
    if (!branchMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!branchMenuRef.current?.contains(event.target as Node)) setBranchMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setBranchMenuOpen(false);
        branchTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [branchMenuOpen]);

  function remember(snapshot: ResearchTask) {
    setObserved((prior) => (prior && isNewerResearchTask(prior, snapshot) ? prior : snapshot));
  }

  function selectBranch(branchId: string) {
    switchingBranch.current=branchId;
    setPendingBranch(branchId);
    setBranchMenuOpen(false);
    setObserved(null);
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('branch', branchId);
        next.delete('action');
        next.delete('delivery');
        ['series', 'attempt', 'view', 'node', 'revision', 'before', 'after', 'diff'].forEach((key) => next.delete(key));
        return next;
      },
      { replace: true, state: location.state },
    );
  }

  function selectTab(tab: ResearchTab) {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (tab === 'brief') next.delete('tab');
        else next.set('tab', tab);
        next.delete('action');
        if (tab !== 'deliveries') next.delete('delivery');
        if (tab !== 'experiments') ['series','attempt','view'].forEach(key=>next.delete(key));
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

  const branchConversation = resolveBranchConversation(viewedBranchId, branches, task.control_version);
  const writingChat = viewedBranchId === (task.write_branch_id ?? task.main_branch_id) ? task.home_conversation_id : null;
  const activeBranchConvId = branchConversation.id ?? (branchConversation.blocked ? writingChat : null);
  const activeConversationBlocked = writingChat ? '' : branchConversation.blocked;
  useExperimentStream(isCompanionWindow() ? null : activeBranchConvId);
  useExperimentUpdates(task.id, viewedBranchId, isCompanionWindow() ? () => {} : onRefresh);
  const tabRefs = useRef<Partial<Record<ResearchTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    const el = tabRefs.current[activeTab];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }, [activeTab]);

  async function requestAutoDraftBrief() {
    const targetConversationId = activeBranchConvId ?? task.home_conversation_id;
    if (!targetConversationId || draftBusy) return;
    setDraftSubmitting(true);
    setDraftError('');
    setDraftNotice('');
    draftRequest.current ??= crypto.randomUUID();
    try {
      const run = await send<{ id: string }>(`/api/conversations/${encodeURIComponent(targetConversationId)}/messages`, {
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

  const chat = activeBranchConvId ? '/chat/' + encodeURIComponent(activeBranchConvId) : null;
  const commitLabel = git?.latest_commit_short_hash ? `#${git.latest_commit_short_hash}` : '未提交';
  const changes = git?.uncommitted_total ?? 0;
  const cleanWorktree = Boolean(counts?.commits_total && changes === 0);
  const tabBadges = {
    brief: null, map: counts?.map_nodes,
    experiments: counts?.experiments_pending
      ? `${counts.experiments_pending} 待处理`
      : counts?.experiments_total || (counts?.experiment_series_total
        ? `${counts.experiment_series_total} 系列` : counts?.experiments_total),
    commits: git?.latest_commit_short_hash ? commitLabel : null,
    deliveries: counts?.deliveries_pending ? `${counts.deliveries_pending} 待验收` : counts?.deliveries_total,
  };
  const activeBranches = branchItems.filter((item) => !item.archived_at);
  const archivedBranches = branchItems.filter((item) => Boolean(item.archived_at));
  const canRenameCurrent = Boolean(currentBranchMeta && !isMainBranch && !viewedBranchArchived && task.status === 'open');
  const renameLabel = isMainBranch
    ? '重命名当前分支（main 保留为主分支名）'
    : viewedBranchArchived
      ? '重命名当前分支（已归档不可改）'
      : task.status !== 'open'
        ? '重命名当前分支（锁定态不可改）'
        : `重命名「${viewedBranchName}」…`;
  const branchParamSuffix = params.get('branch') ? `&branch=${encodeURIComponent(viewedBranchId)}` : '';

  return (
    <div className="mx-auto max-w-6xl min-w-0">
      <header className="mb-4 grid gap-3.5 rounded-2xl border border-line bg-white p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <BackLink to="/research" className="button-compact rounded-full">返回研发工作台</BackLink>
              <span role="status" className={`rounded-full border px-2.5 py-0.5 font-medium ${statusBadgeClass(task.status)}`}>
                {researchStatuses[task.status] ?? '状态待确认'}
              </span>
              {(ps&&ps!=='legacy'||ap)&&<span className="rounded-full border border-line px-2 py-0.5 text-control">{planState}</span>}
              {/* 顶栏全局分支切换下拉（联动全部 5-Tab） */}
              <div ref={branchMenuRef} className="relative inline-block max-w-full">
                <button
                  ref={branchTriggerRef}
                  type="button"
                  aria-label="切换查看分支"
                  aria-haspopup="menu"
                  aria-expanded={branchMenuOpen}
                  onClick={() => setBranchMenuOpen((open) => !open)}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[10px] border border-line bg-white px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:border-[#cbd5e1] hover:bg-canvas"
                >
                  <GitBranch size={13} className="shrink-0 text-brand" aria-hidden="true" />
                  <strong className="max-w-[200px] truncate">
                    {viewedBranchName}{isMainBranch ? '（主分支）' : viewedBranchArchived ? '（只读）' : ''}
                  </strong>
                  <span className="rounded-md border border-[#cde0d8] bg-[#eef5f2] px-1.5 py-px font-mono text-[11px] font-semibold text-brand">
                    {commitLabel}
                  </span>
                  {changes > 0 && !viewedBranchArchived && (
                    <span className="text-[11px] text-[#80551d]">+{changes}</span>
                  )}
                  <ChevronDown size={13} className="shrink-0 text-control" aria-hidden="true" />
                </button>
                {branchMenuOpen && (
                  <div
                    role="menu"
                    aria-label="切换研发工作台查看分支"
                    className="absolute top-[calc(100%+6px)] left-0 z-40 grid max-h-[55dvh] min-w-[260px] max-w-[min(340px,calc(100vw-32px))] gap-0.5 overflow-y-auto rounded-xl border border-line bg-white p-1.5 shadow-[0_12px_30px_rgba(15,23,42,0.12)]"
                  >
                    <div className="px-2 py-1 text-[11px] font-semibold text-muted">
                      活跃分支（各自会话均可直接对话）
                    </div>
                    {activeBranches.map((item) => {
                      const selected = item.id === viewedBranchId;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          onClick={() => selectBranch(item.id)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 px-2.5 py-2 text-left text-xs ${
                            selected ? 'bg-[#eef5f2] font-semibold text-brand' : 'bg-transparent text-ink hover:bg-[#f3f4f6]'
                          }`}
                        >
                          <span className="min-w-0 truncate">
                            {item.name}{item.id === task.main_branch_id ? ' · 主分支' : ''}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1.5">
                            {item.active_conversation && (
                              <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-1.5 text-[10.5px] text-brand">1 活跃</span>
                            )}
                            {selected && <Check size={13} aria-hidden="true" />}
                          </span>
                        </button>
                      );
                    })}
                    {archivedBranches.length > 0 && (
                      <>
                        <div className="mt-1 px-2 py-1 text-[11px] font-semibold text-muted">已归档分支 · 只读</div>
                        {archivedBranches.map((item) => {
                          const selected = item.id === viewedBranchId;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              onClick={() => selectBranch(item.id)}
                              className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 px-2.5 py-2 text-left text-xs ${
                                selected ? 'bg-[#eef5f2] font-semibold text-brand' : 'bg-transparent text-ink hover:bg-[#f3f4f6]'
                              }`}
                            >
                              <span className="min-w-0 truncate">{item.name} · 仅读</span>
                              <span className="inline-flex shrink-0 items-center gap-1.5">
                                <span className="rounded-full border border-line bg-canvas px-1.5 text-[10.5px] text-control">只读</span>
                                {selected && <Check size={13} aria-hidden="true" />}
                              </span>
                            </button>
                          );
                        })}
                      </>
                    )}
                    <div role="separator" className="my-1 h-px bg-line" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canRenameCurrent}
                      onClick={() => {
                        setBranchMenuOpen(false);
                        if (currentBranchMeta) setRenamingBranch(currentBranchMeta);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-xs text-ink hover:bg-[#f3f4f6] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Pencil size={13} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 truncate">{renameLabel}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="relative flex flex-wrap items-center gap-2 max-md:w-full">
            <ResearchZipLink task={task.id} branch={viewedBranchId}>导出 Markdown (.zip)</ResearchZipLink>
            <ResearchConversationControl
              key={viewedBranchId}
              task={task}
              branchId={viewedBranchId}
              readonly={isReadonly}
              onRefresh={onRefresh}
              onChanged={snapshot => { remember(snapshot); if (isCompanionWindow()) onRefresh(); }}
            />
            <Button
              className="button-secondary button-compact text-xs text-brand"
              disabled={isReadonly}
              onClick={() => setAdjusting(task.head.state.phase)}
            >
              阶段纠偏与任务偏好
            </Button>
            <ResearchControls task={{ ...task, workbench }} onChanged={(snapshot) => { remember(snapshot); onRefresh(); }} />
          </div>
        </div>
        <div>
          <h1 className="m-0 text-[17px] font-semibold text-ink [overflow-wrap:anywhere]">{task.title}</h1>
          <p className="mt-1 mb-0 text-xs text-muted">
            {viewedBranchArchived
              ? `当前全页 5 个标签页展示已归档分支「${viewedBranchName}」（严格只读，支持浏览、对比、分叉与导出 ZIP）。`
              : `当前全页 5 个标签页均展示分支「${viewedBranchName}」；分支间会话互不锁死，按全局研发队列有序推进。`}
          </p>
        </div>

        {viewedBranchArchived && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#eed7ab] bg-[#fef8ec] px-3.5 py-2.5 text-xs text-[#80551d]">
            <span className="flex items-center gap-1.5">
              <LockKeyhole size={14} className="shrink-0" aria-hidden="true" />
              <strong>已归档分支（严格只读）</strong> — 可自由浏览 5-Tab 历史、A/B 对比、分叉与导出 ZIP，已禁用所有写操作与重命名。
            </span>
            <Button type="button" variant="secondary" compact onClick={() => selectBranch(task.main_branch_id)}>
              切回主分支
            </Button>
          </div>
        )}

        {task.status === 'completed' && latest?.status === 'accepted' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-4 py-3 text-xs text-brand">
            <span><strong>✓ 本轮研发已验收完成</strong> · 已固定里程碑提交 {commitLabel}</span>
            <div className="flex flex-wrap gap-2">
              {latest.knowledge_draft_id
                ? <Link to={'/knowledge/reviews/' + encodeURIComponent(latest.knowledge_draft_id)} className="button button-secondary text-xs">前往审阅草稿 ↗</Link>
                : <Link to={`?tab=deliveries&delivery=${latest.id}&action=draft${branchParamSuffix}`} className="button button-secondary text-xs">转为知识库草稿</Link>}
              <Link to={`?tab=deliveries&delivery=${latest.id}&action=restart${branchParamSuffix}`} className="button text-xs">基于本次验收开启新一轮</Link>
            </div>
          </div>
        )}
        <section className="grid gap-3 rounded-xl border border-line bg-canvas p-4" aria-label="研发阶段进展">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <strong>研发阶段进展</strong>
              <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 font-semibold text-brand">
                {ps==='planning'||ps==='revision_pending'||ap ? planState : task.head.state.phase_pinned ? '阶段已锁定' : '自动推进'}
              </span>
              <span className="text-muted">{ps==='planning'||ps==='revision_pending'?'等待核对研究计划，当前仅可勘察与澄清。':'助手根据证据收敛情况推进阶段'}</span>
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-4">
            {phases.map((phase, index) => {
              const current = index === stage;
              return <button type="button" key={phase} aria-current={current ? 'step' : undefined}
                disabled={isReadonly} onClick={() => setAdjusting(phase)}
                className={`rounded-xl border px-3.5 py-2.5 text-left enabled:cursor-pointer enabled:hover:border-brand disabled:opacity-70 ${current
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
        className="mb-5 flex max-w-full min-w-0 items-center gap-1 overflow-x-auto border-b border-line max-md:flex-wrap max-md:gap-1.5 max-md:overflow-x-visible max-md:pb-2.5"
      >
        {WORKBENCH_TABS.map(({ id, label }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              ref={(el) => { tabRefs.current[id] = el; }}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(id)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-sm text-control whitespace-nowrap transition-colors hover:text-ink aria-selected:border-brand aria-selected:font-semibold aria-selected:text-brand max-md:min-h-[34px] max-md:rounded-lg max-md:border max-md:border-transparent max-md:bg-canvas max-md:px-2.5 max-md:py-1.5 max-md:text-xs max-md:hover:border-line max-md:hover:bg-white max-md:aria-selected:border-[#cde0d8] max-md:aria-selected:bg-[#eef5f2] max-md:aria-selected:text-brand"
            >
              {label}
              {tabBadges[id] != null && <span className={(id === 'deliveries' && counts?.deliveries_pending) || (id === 'experiments' && counts?.experiments_pending)
                ? 'rounded-full bg-[#b45309] px-1.5 py-0.5 text-[10.5px] text-white tabular-nums'
                : 'rounded-full border border-line bg-canvas px-1.5 py-0.5 text-[10.5px] text-control tabular-nums'}>
                {tabBadges[id]}
              </span>}
            </button>
          );
        })}
      </nav>

      {/* Tab 1: 简报与方法 */}
      {activeTab === 'brief' && (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="grid min-w-0 gap-4">
          <ResearchBrief brief={task.head.state.brief} initialGoal={task.initial_goal}
            autopilotBlocked={ap?.status === 'blocked_user'} autopilotBlockedCount={ap?.pending_decisions.length ?? 0}
            phase={researchPhases[task.head.state.phase]} topic={task.current_topic}
            onOpenTopic={(node) => setParams({ tab: 'map', node, ...(params.get('branch') ? { branch: viewedBranchId } : {}) }, { state: location.state })}
            onAutoDraft={!isReadonly && chat ? () => void requestAutoDraftBrief() : undefined}
            autoDraftBusy={draftBusy} autoDraftNotice={draftNotice} autoDraftChat={chat} />
          <ResearchFixedDocuments key={task.id+':'+viewedBranchId} task={{ ...task, workbench }} onRefresh={onRefresh} planStatus={ps} planBaseline={planBaseline}
            onChanged={(snapshot) => { remember(snapshot); onRefresh(); }} />
          </div>

          <aside className="grid gap-4 lg:sticky lg:top-4">
            <WorkbenchPanel title="推进与计划态势"><div className="grid min-w-0 gap-2 text-xs">
            <strong>{planState}</strong><span>计划基线：{planBaseline}</span>
            {pilot.data&&<span className="tabular-nums">必答议题：{pilot.data.required_progress.done} / {pilot.data.required_progress.total} 已解决</span>}
            {ap&&<><span>待拍板 {ap.pending_decisions.length} 项 · 待审草稿 {ap.async_ledger.filter(x=>x.kind==='knowledge_draft').length} 份</span><span>检查点档位：{profileNames[ap.checkpoint_profile]}</span></>}
            {pilot.error&&<ErrorBox message={pilot.error}/>}<div className="flex flex-wrap items-center gap-2">{activeBranchConvId&&<Link to={'/chat/'+encodeURIComponent(activeBranchConvId)}>{awaitingPlan?'返回对话审阅提案':'管理待拍板与续跑'}</Link>}<DefaultPrompts onNotice={setSettingsNotice}/>{settingsNotice&&<p role="status" className="text-xs text-brand">{settingsNotice}</p>}</div></div></WorkbenchPanel>
            <WorkbenchPanel title="工作区与提交状态">
              <dl className="m-0 grid gap-2 text-xs">
                <div className="flex justify-between gap-2"><dt className="text-muted">查看分支</dt>
                  <dd className="m-0 min-w-0 break-words font-mono">{viewedBranchName}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-muted">最新提交</dt>
                  <dd className="m-0 font-mono" title={git?.latest_commit_message ?? undefined}>{commitLabel}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-muted">未提交变更</dt>
                  <dd className="m-0 text-brand">{cleanWorktree || viewedBranchArchived ? '工作区干净' : changes ? `${changes} 项改动` : '待首次提交'}</dd></div>
                {workbench?.branch_conversations && <div className="flex justify-between gap-2"><dt className="text-muted">分支会话</dt>
                  <dd className="m-0">{workbench.branch_conversations.active} 活跃 / {workbench.branch_conversations.history} 历史</dd></div>}
              </dl>
              <div className="mt-3 grid gap-2 border-t border-line pt-3">
                <div className="flex flex-wrap gap-2">
                  <Link to={`?tab=commits${branchParamSuffix}`} className="button button-secondary button-compact flex-1 text-xs">查看工作区变更</Link>
                  {cleanWorktree || isReadonly ? <Button compact className="flex-1" disabled>提交当前变更</Button>
                    : <Link to={`?tab=commits&action=save${branchParamSuffix}`} className="button button-compact flex-1 text-xs">提交当前变更</Link>}
                </div>
                <ResearchZipLink task={task.id} branch={viewedBranchId}>导出当前分支 Markdown (.zip)</ResearchZipLink>
                <p className="m-0 break-words text-[11.5px] text-muted">只读打包 RESEARCH_RULES.md、PLAN.md、HANDOFF.md、BRIEF.md、MAP.md、材料索引、研发成果和实验回执。</p>
              </div>
            </WorkbenchPanel>
          </aside>
        </div>
      )}

      {/* Tab 2: 研究地图 */}
      {activeTab === 'map' && <EmbeddedResearchMap taskId={task.id} branchId={viewedBranchId}
        activeConversationId={activeBranchConvId} activeConversationBlocked={activeConversationBlocked} workbenchQuery={params} onWorkbenchQuery={(next) =>
        setParams({ tab: 'map', ...(params.get('branch') ? { branch: viewedBranchId } : {}), ...next }, { replace: true, state: location.state })} onChanged={onMapChanged} />}

      {/* Tab 3: 独立实验 */}
      {activeTab === 'experiments' && <EmbeddedResearchExperiments onChanged={onRefresh} taskId={task.id} branchId={viewedBranchId} />}

      {/* Tab 4: 分支与提交 */}
      {activeTab === 'commits' && (
        <ResearchCommits
          key={`${task.id}:${viewedBranchId}:${params.get('action') ?? ''}`}
          task={task}
          initialBranch={viewedBranchId}
          onDeleted={onDeleted}
          onSelectBranch={selectBranch}
          startSave={params.get('action') === 'save'}
          onRefresh={() => {
            // selectBranch 已发起 URL 切换时，由新地址的 useResource 自动读取。
            // 不能在 router 提交前先递增旧地址的刷新版本，尤其是刚删除的分支。
            if(switchingBranch.current && switchingBranch.current!==params.get('branch'))return;
            onRefresh();
          }}
          onChanged={(next) => {
            remember(next);
            onRefresh();
          }}
        />
      )}

      {/* Tab 5: 研发成果 */}
      {activeTab === 'deliveries' && (
        <EmbeddedResearchDeliveries
          key={`${task.id}:${viewedBranchId}`}
          task={task}
          branchId={viewedBranchId}
          onSelectBranch={selectBranch}
          onRefresh={onRefresh}
          onChanged={(next) => {
            remember(next);
            onRefresh();
          }}
        />
      )}

      {adjusting && (
        <ResearchFocus key={viewedBranchId}
          task={{ ...task, workbench }}
          branchId={viewedBranchId}
          initialPhase={adjusting}
          onClose={() => setAdjusting(null)}
          onRefresh={() => {
            setAdjusting(null);
            onRefresh();
          }}
          onTaskSynced={(snapshot) => {
            remember(snapshot);
            onRefresh();
          }}
          onSaved={(snapshot) => {
            remember(snapshot);
            setAdjusting(null);
            onRefresh();
          }}
        />
      )}
      {renamingBranch && (
        <RenameBranchDialog
          taskId={task.id}
          branch={renamingBranch}
          onClose={() => setRenamingBranch(null)}
          onRenamed={onRefresh}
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
  const [params] = useSearchParams();
  const [reload, setReload] = useState(0);
  const { version, refresh: notify } = useWorkspace();
  const refresh = useCallback(() => {
    if (isCompanionWindow()) notify();
    else setReload(value => value + 1);
  }, [notify]);
  const [deleted, setDeleted] = useState<{ taskId: string; name: string }>();
  useEffect(() => {
    if (!deleted) return;
    const timer = window.setTimeout(() => setDeleted(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [deleted]);
  const selectedBranch = params.get('branch');
  const taskUrl = taskId && !revisionId
    ? researchApi(taskId) + (selectedBranch ? `?branch_id=${encodeURIComponent(selectedBranch)}` : '')
    : null;
  const task = useResource<ResearchTask>(taskUrl, reload + (isCompanionWindow() ? version : 0));
  if (taskId && branchId && revisionId) {
    return <FixedRevision taskId={taskId} branchId={branchId} revisionId={revisionId} />;
  }
  return (
    <>
      {deleted && deleted.taskId === taskId && <p role="status" className="fixed bottom-5 left-1/2 z-50 m-0 max-w-[90vw] -translate-x-1/2 break-words rounded-xl border border-line bg-white px-4 py-2 text-sm text-brand shadow-sm">已删除分支「{deleted.name}」。</p>}
      {task.data && (
        <CurrentResearch
          onDeleted={(name) => setDeleted({ taskId: taskId!, name })}
          key={task.data.id}
          loaded={task.data}
          refreshing={task.loading}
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
