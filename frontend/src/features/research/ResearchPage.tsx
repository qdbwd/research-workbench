import { useRef, useState } from 'react';
import {
  ChevronRight,
  ExternalLink,
  FileClock,
  FlaskConical,
  MessageSquare,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, messageOf, send, usePagedResource, useResource } from '../../shared/api/api';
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
import {
  displayResearchTitle,
  isNewerResearchTask,
  researchApi,
  researchCapabilities,
  researchPath,
  researchPhases,
  researchStatuses,
  revisionSuffix,
} from './api';
import type { ResearchRevision, ResearchSummary, ResearchTask, RevisionSummary } from './api';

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

export function RevisionHistory({ task, endpoint }: { task: ResearchTask; endpoint: string }) {
  const location = useLocation();
  const returnToWorkbench = returnLinkState(location, '返回研发工作台');
  const [before, setBefore] = useState<number | null>(null);
  const revisions = useResource<{ items: RevisionSummary[]; next_before: number | null }>(
    before === null ? endpoint : `${endpoint}?before=${before}`,
    task.head.id,
  );
  const history = researchPath(task.id) + revisionSuffix(task.write_branch_id ?? task.main_branch_id);
  return (
    <WorkbenchPanel title="自动修订" description="打开固定修订，查看当时保存的简报。">
      <ErrorBox message={revisions.error} />
      {revisions.loading && !revisions.data && <Loading />}
      {revisions.data && (
        <ul className="m-0 list-none divide-y divide-line p-0">
          {revisions.data.items.map((item) => (
            <li key={item.id}>
              <Link
                className="group block rounded-lg px-2 py-2.5 text-xs hover:bg-canvas hover:no-underline"
                to={`${history}/${item.id}`}
                state={returnToWorkbench}
              >
                <span className="flex min-w-0 items-center gap-1.5 font-semibold text-ink">
                  <FileClock size={14} className="text-muted" aria-hidden="true" /> 版本 {item.number}
                  {item.id === task.head.id && (
                    <span className="ml-auto rounded-full bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand">
                      当前
                    </span>
                  )}
                </span>
                <span className="mt-1 block text-control [overflow-wrap:anywhere]">
                  {item.reason}
                </span>
                <time dateTime={item.created_at} className="mt-1 block text-[11px] text-muted">
                  {formatDate(item.created_at)}
                </time>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {(revisions.data?.next_before ?? null) !== null && (
          <Button
            className="button-secondary rounded-full text-xs"
            disabled={revisions.loading}
            onClick={() => setBefore(revisions.data?.next_before ?? null)}
          >
            更早版本
          </Button>
        )}
        {before !== null && (
          <Button
            className="button-secondary rounded-full text-xs"
            disabled={revisions.loading}
            onClick={() => setBefore(null)}
          >
            回到最新
          </Button>
        )}
      </div>
    </WorkbenchPanel>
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
  const [observed, setObserved] = useState<ResearchTask | null>(null);
  const [editing, setEditing] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [confirmation, setConfirmation] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftNotice, setDraftNotice] = useState('');
  const [draftError, setDraftError] = useState('');

  // 丢失旧响应后重放可能返回较早的回执；当前页仍以已知的最新修订为准。
  const task = observed && isNewerResearchTask(observed, loaded) ? observed : loaded;
  const activeTab = resolveTab(params.get('tab'), defaultTab);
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
        return next;
      },
      { replace: true },
    );
  }

  async function requestAutoDraftBrief() {
    if (!task.home_conversation_id || draftBusy) return;
    setDraftBusy(true);
    setDraftError('');
    setDraftNotice('');
    try {
      await send(`/api/conversations/${encodeURIComponent(task.home_conversation_id)}/messages`, {
        content:
          '请基于当前研发目标与已关联材料，先梳理研究范围、约束条件、验收标准与下一步，并调用 set_research_focus 补全研发简报空白字段、匹配合适的专业方法，完成后给出简要说明。',
        request_key: crypto.randomUUID(),
      });
      setDraftNotice('已向关联会话发送草拟简报请求，助手完成调用后刷新页面即可看到最新简报与专业方法。');
    } catch (failure) {
      setDraftError(messageOf(failure));
    } finally {
      setDraftBusy(false);
    }
  }

  const shortTitle = displayResearchTitle(task.title, 44);
  const activeCapabilities = task.head.state.active_capabilities ?? [];
  const capabilityLabels = activeCapabilities.map(
    (item) => researchCapabilities[item] ?? item,
  );
  const capabilitySourceLabel =
    task.head.state.capability_override != null
      ? '用户已锁定'
      : task.head.state.capability_source === 'assistant'
        ? '助手自动匹配'
        : task.head.state.capability_source === 'user'
          ? '用户指定'
          : '系统默认';

  return (
    <div className="mx-auto max-w-6xl">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="[&>a]:mb-0">
          <BackLink to="/research">返回研发工作台</BackLink>
        </div>
        {task.home_conversation_id && (
          <Link
            to={`/chat/${encodeURIComponent(task.home_conversation_id)}`}
            className="button button-secondary rounded-full text-xs"
          >
            <ExternalLink size={14} aria-hidden="true" /> 打开关联会话
          </Link>
        )}
      </div>

      {/* 紧凑单任务页头 */}
      <header className="mb-4 flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div className="min-w-0 flex-1">
          <h1
            className="m-0 text-2xl font-semibold tracking-tight text-ink [overflow-wrap:anywhere]"
            title={task.title}
          >
            {shortTitle}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
            <span
              role="status"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium ${statusBadgeClass(task.status)}`}
            >
              {researchStatuses[task.status] ?? task.status}
            </span>
            <span className="rounded-full border border-line bg-canvas px-2.5 py-0.5 text-control">
              {task.write_branch_name ?? 'main'} · V{task.head.number}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-0.5 font-medium text-brand">
              <FlaskConical size={12} aria-hidden="true" />
              {researchPhases[task.head.state.phase] ?? task.head.state.phase}
            </span>
            <span className="rounded-full border border-line bg-[#f3f4f6] px-2.5 py-0.5 text-control">
              专业方法：
              {capabilityLabels.length ? capabilityLabels.join(' · ') : '待自动匹配'}
            </span>
            {!editing && task.status === 'open' && (
              <button
                type="button"
                onClick={() => setAdjusting(true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border-0 bg-transparent px-2 py-0.5 text-xs font-medium text-brand hover:bg-[#eef5f2]"
              >
                <SlidersHorizontal size={12} aria-hidden="true" /> 调整阶段与方法
              </button>
            )}
            {confirmation && (
              <span role="status" className="font-medium text-brand">
                简报已保存
              </span>
            )}
          </div>
        </div>

        {!editing && (
          <div className="shrink-0">
            <ResearchControls
              task={task}
              onChanged={(snapshot) => {
                remember(snapshot);
                onRefresh();
              }}
            />
          </div>
        )}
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
              className={`relative cursor-pointer border-0 border-b-2 bg-transparent px-3.5 py-2.5 text-sm whitespace-nowrap transition-colors ${
                active
                  ? 'border-brand font-semibold text-brand'
                  : 'border-transparent font-medium text-muted hover:text-ink'
              }`}
            >
              {label}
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
              materials={task.head.state.material_refs}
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
            />
          )}

          <aside className="grid gap-4">
            <section className="rounded-2xl border border-line bg-white p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h2 className="m-0 text-sm font-semibold text-ink">阶段与专业方法</h2>
                {!editing && task.status === 'open' && (
                  <button
                    type="button"
                    onClick={() => setAdjusting(true)}
                    className="cursor-pointer rounded-full border-0 bg-transparent px-2 py-0.5 text-xs font-medium text-brand hover:bg-[#eef5f2]"
                  >
                    调整
                  </button>
                )}
              </div>
              <p className="mt-0 mb-3 text-xs leading-relaxed text-muted">
                决定助手当前装配的调研方法论提示词；未锁定时助手可随阶段自动切换。
              </p>
              <dl className="m-0 grid gap-2 text-xs">
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2">
                  <dt className="text-muted">当前阶段</dt>
                  <dd className="m-0 font-semibold text-brand">
                    {researchPhases[task.head.state.phase] ?? task.head.state.phase}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2">
                  <dt className="shrink-0 text-muted">专业方法</dt>
                  <dd className="m-0 text-right font-medium text-ink">
                    {capabilityLabels.length ? (
                      capabilityLabels.join(' · ')
                    ) : (
                      <span className="font-normal text-muted">首轮推进自动匹配</span>
                    )}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2">
                  <dt className="text-muted">来源</dt>
                  <dd className="m-0 text-control">{capabilitySourceLabel}</dd>
                </div>
                {task.head.state.capability_reason && (
                  <div className="rounded-lg border border-[#eef0f2] bg-canvas px-3 py-2">
                    <dt className="text-muted">匹配说明</dt>
                    <dd className="mt-1 mb-0 ml-0 text-control [overflow-wrap:anywhere]">
                      {task.head.state.capability_reason}
                    </dd>
                  </div>
                )}
              </dl>
            </section>

            <RevisionHistory key={task.head.branch_id} task={task} endpoint={endpoint} />
          </aside>
        </div>
      )}

      {/* Tab 2: 研究地图 */}
      {activeTab === 'map' && <EmbeddedResearchMap taskId={task.id} />}

      {/* Tab 3: 独立实验 */}
      {activeTab === 'experiments' && <EmbeddedResearchExperiments taskId={task.id} />}

      {/* Tab 4: 分支与提交 */}
      {activeTab === 'commits' && (
        <ResearchCommits
          key={task.id}
          task={task}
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
          onChanged={(next) => {
            remember(next);
            onRefresh();
          }}
        />
      )}

      {adjusting && (
        <ResearchFocus
          task={task}
          onClose={() => setAdjusting(false)}
          onRefresh={() => {
            setAdjusting(false);
            onRefresh();
          }}
          onSaved={(snapshot) => {
            remember(snapshot);
            setAdjusting(false);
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
  const task = useResource<ResearchTask>(
    taskId && !revisionId ? researchApi(taskId) : null,
    reload,
  );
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
          onRefresh={() => setReload((v) => v + 1)}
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
