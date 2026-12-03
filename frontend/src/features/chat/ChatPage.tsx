import { Button } from '../../shared/ui/Button';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Archive, ArchiveRestore, FileText, ArrowDown, Check, Copy, FlaskConical, GitFork, MessageSquare, Pause, Trash2, X } from 'lucide-react';
import {
  ApiError,
  messageOf,
  send,
  terminal,
  usePagedResource,
  useResource,
} from '../../shared/api/api';
import type { CollectionPage } from '../../shared/api/api';
import { Badge, Empty, ErrorBox, Loading, Markdown } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import type {
  ChangeSet,
  Conversation,
  ConversationProject,
  Run,
  Source,
} from '../../shared/types/types';
import { useWorkspace } from '../../shared/state/workspace';
import { useActivityDirectoryIds, useApplicationActivity } from '../activity/ApplicationActivity';
import { ExecutionApprovals } from '../permissions/ExecutionApprovals';
import { ContextUsage } from './ContextUsage';
import { ComposerControls } from './ComposerControls';
import { ComposerProjectPicker } from './ComposerProjectPicker';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { conversationProjectsPath, forkConversation, patchConversation } from './conversationApi';
import { MountedKnowledgeChips, type MountProps } from './KnowledgeMount';
import { basePath as retrievalPath, type Collection } from '../tools/retrieval/types';
import { useComposerDraft } from './useComposerDraft';
import { ComposerRecovery } from './ComposerRecovery';
import type { DraftData } from './drafts/store';
import { LiveRunPanel } from '../runs/LiveRunPanel';
import { RunProcessTrace } from './RunProcessTrace';
import { RunPauseControl } from '../runs/RunPauseControl';
import { RunQuestions } from '../runs/RunQuestions';
import { RunChildren } from '../runs/RunChildren';
import { RunOutcome } from '../runs/RunOutcome';
import { runTitle } from '../runs/runPresentation';
import { useMessageHistory } from './useMessageHistory';
import { ChatEvidencePane, useNarrowChatPane } from './ChatEvidencePane';
import type { EvidenceTab } from './ChatEvidencePane';
import { ResearchDockLip } from '../research/ResearchDockLip';
import { ResearchChatPane } from '../research/ResearchChatPane';
import type { TrialCatalog } from './ResearchTrialStarter';
import { isNewerResearchTask, researchApi } from '../research/api';
import { nodeStatuses, type ResearchMap } from '../research/mapApi';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';
import type { ResearchTask } from '../research/api';

type ConversationSettings = { permission_mode: string; reasoning_effort: string; revision: number };

export function ChatPage({ model, modelEnabled }: { model?: string; modelEnabled?: boolean } = {}) {
  const { conversationId } = useParams();
  const location = useLocation();
  const returnToChat = returnLinkState(location, '返回对话');
  const [evidenceView, setEvidenceView] = useState<{
    conversation: string | undefined; tabs: EvidenceTab[]; active: string | null; narrowVisible: boolean;
  }>({ conversation: conversationId, tabs: [], active: null, narrowVisible: false });
  const evidenceTriggers = useRef(new Map<string, HTMLAnchorElement>());
  const narrow = useNarrowChatPane();
  const currentEvidence = evidenceView.conversation === conversationId ? evidenceView : null;
  const shownEvidence = currentEvidence && (!narrow || currentEvidence.narrowVisible) ? currentEvidence.active : null;
  const openEvidence = (id: string, label: string, trigger: HTMLAnchorElement) => {
    evidenceTriggers.current.set(id, trigger);
    setEvidenceView((previous) => {
      const tabs = previous.conversation === conversationId ? previous.tabs : [];
      return { conversation: conversationId, tabs: tabs.some((tab) => tab.id === id) ? tabs : [...tabs, { id, label }],
        active: id, narrowVisible: true };
    });
  };
  const restoreCitationFocus = (id: string) => {
    const trigger = evidenceTriggers.current.get(id);
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  };
  const closeEvidence = (id: string) => {
    if (!currentEvidence) return;
    const index = currentEvidence.tabs.findIndex((tab) => tab.id === id);
    const tabs = currentEvidence.tabs.filter((tab) => tab.id !== id);
    const active = currentEvidence.active === id ? tabs[Math.min(index, tabs.length - 1)]?.id ?? null : currentEvidence.active;
    setEvidenceView({ ...currentEvidence, tabs, active });
    if (!active) restoreCitationFocus(id);
    evidenceTriggers.current.delete(id);
  };
  useEffect(() => () => evidenceTriggers.current.clear(), [conversationId]);
  const navigate = useNavigate();
  const { version, refresh } = useWorkspace();
  const activeConversation = useRef(conversationId);
  useEffect(() => {
    activeConversation.current = conversationId;
    return () => { activeConversation.current = undefined; };
  }, [conversationId]);
  // 直达历史链接也需要归档和归属信息，不能从当前侧栏分页推断。
  const summaries = useResource<Conversation[]>(conversationId ? '/api/conversations?include_archived=true' : null, version);
  const listedConversation = Array.isArray(summaries.data) ? summaries.data.find((item) => item.id === conversationId) : undefined;
  const [editedConversation, setEditedConversation] = useState<{ observed?: Conversation; value: Conversation }>();
  const currentConversation = editedConversation?.value.id === conversationId && editedConversation?.observed === listedConversation
    ? editedConversation?.value : listedConversation;
  const archived = Boolean(currentConversation?.archived_at);
  const checkingArchive = Boolean(conversationId && !currentConversation && (summaries.loading || summaries.error));
  // 主动向全局活动观察者注册当前会话，确保直达折叠项目内或长列表末尾的会话也能拿到最新未读状态。
  useActivityDirectoryIds(useMemo(
    () => (conversationId && !archived ? [conversationId] : []),
    [conversationId, archived],
  ));
  const { data: activityData, mounted: activityMounted, observedIds, refresh: refreshActivity } = useApplicationActivity();
  const autoReadConversation = useRef<string | undefined>(undefined);
  const listedConversationRef = useRef(listedConversation);
  useEffect(() => {
    listedConversationRef.current = listedConversation;
  }, [listedConversation]);
  const currentActivity = conversationId ? activityData?.conversations[conversationId] : undefined;
  const hasUnread = Boolean(currentActivity?.unread || currentConversation?.manual_unread);
  // 挂载在真实 ApplicationActivity 下必须等到包含当前会话的活动快照就绪，防止 /conversations 先返回时提前落锁漏清 Run 未读。
  const activityReady = activityMounted
    ? Boolean(conversationId && activityData !== null && observedIds.split(',').includes(conversationId))
    : currentConversation !== undefined;
  useEffect(() => {
    if (!conversationId) {
      autoReadConversation.current = undefined;
      return;
    }
    if (archived || checkingArchive || !activityReady) return;
    if (autoReadConversation.current === conversationId) return;
    autoReadConversation.current = conversationId;
    if (!hasUnread) return;
    // 用 activeConversation ref 守卫跨会话乱序，不因 5 秒活动轮询的 cleanup 误杀同会话在途 PATCH 回调。
    void patchConversation(conversationId, { manual_unread: false })
      .then((updated) => {
        if (activeConversation.current !== conversationId) return;
        setEditedConversation({ observed: listedConversationRef.current, value: updated });
        refreshActivity();
      })
      .catch(() => {
        if (autoReadConversation.current === conversationId) {
          autoReadConversation.current = undefined;
        }
      });
  }, [conversationId, archived, checkingArchive, activityReady, hasUnread, refreshActivity]);
  const [deletingConversation, setDeletingConversation] = useState<string>();
  // 仅新建会话需要在输入框上方选择项目；老会话改归属走侧栏菜单或拖拽，避免多余顶栏占位。
  const projectDirectory = useResource<{ items: ConversationProject[] }>(!conversationId ? conversationProjectsPath : null, version);
  const [createdProject, setCreatedProject] = useState<{ value: ConversationProject; observed: typeof projectDirectory.data }>();
  const projects = projectDirectory.data?.items ?? [];
  const [searchParams, setSearchParams] = useSearchParams();
  const anchor = searchParams.get('message');
  const research = useResource<ResearchTask | null>(
    conversationId ? `/api/conversations/${encodeURIComponent(conversationId)}/research-task` : null,
    version,
  );
  const [researchTab, setResearchTab] = useState<{ taskId: string; selected: boolean } | null>(null);
  const tabId = useId();
  const strip = useRef<HTMLButtonElement>(null);
  const conversationTab = useRef<HTMLButtonElement>(null);
  const openedResearchTab = useRef<HTMLButtonElement>(null);
  const [controlledResearch, setControlledResearch] = useState<ResearchTask | null>(null);
  const loadedResearch = conversationId && research.data?.home_conversation_id === conversationId ? research.data : null;
  const currentResearch = loadedResearch && controlledResearch?.id === loadedResearch.id
    && isNewerResearchTask(controlledResearch, loadedResearch) ? controlledResearch : loadedResearch;
  const researchTask = currentResearch?.home_conversation_id === conversationId ? currentResearch : null;
  const hasResearchTab = Boolean(!archived && !checkingArchive && researchTask && researchTab?.taskId === researchTask.id);
  const showResearch = hasResearchTab && researchTab?.selected;
  function selectResearchTab(selected: boolean) {
    if (!researchTask) return;
    setResearchTab({ taskId: researchTask.id, selected });
    requestAnimationFrame(() => (selected ? openedResearchTab.current : conversationTab.current)?.focus({ preventScroll: true }));
  }
  function closeResearchTab() {
    setResearchTab(null);
    requestAnimationFrame(() => strip.current?.focus({ preventScroll: true }));
  }
  const followupId = searchParams.get('followup_node');
  const followupRevision = searchParams.get('followup_revision');
  const followup = useResource<ResearchMap>(researchTask && followupId
    ? researchApi(researchTask.id) + '/map' + (followupRevision ? '?revision_id=' + encodeURIComponent(followupRevision) : '') : null,
  researchTask?.head.id);
  const followupNode = followupId ? followup.data?.nodes.find((node) => node.id === followupId) : null;
  const loadingFollowup = Boolean(followupId && (research.loading || followup.loading));
  const clearFollowup = useCallback(() => {
    setSearchParams((previous) => {
      if (previous.get('followup_node') !== followupId || previous.get('followup_revision') !== followupRevision) return previous;
      const next = new URLSearchParams(previous);
      next.delete('followup_node');
      next.delete('followup_revision');
      return next;
    }, { replace: true });
  }, [followupId, followupRevision, setSearchParams]);

  const researchBound = Boolean(researchTask && !['closed', 'completed'].includes(researchTask.status));
  const draftProject = searchParams.get('project');
  const composer = useComposerDraft(conversationId, searchParams.get('draft') ?? undefined,
    !conversationId && draftProject && /^[0-9a-f-]{36}$/.test(draftProject) ? draftProject : undefined);
  const { state: composerState, session: composerSession } = composer;
  useEffect(() => {
    if (!followupId || loadingFollowup || composerState.record?.pending) return;
    const missingTask = !researchTask && !research.error;
    if (missingTask || (followup.data && !followupNode)) clearFollowup();
  }, [followupId, loadingFollowup, composerState.record?.pending, researchTask, research.error, followup.data, followupNode, clearFollowup]);
  const { content, selected, mode, knowledgeOnly, delegation, reasoning, permission, researchMode, trialCase, browserMode, ragScope, collectionIds } = composerState.data;
  const projectId = (conversationId ? currentConversation?.project_id : composerState.record?.projectId) ?? null;
  const projectOptions = createdProject && createdProject.observed === projectDirectory.data
    && !projects.some((item) => item.id === createdProject.value.id) ? [...projects, createdProject.value] : projects;
  const trial = useResource<Pick<TrialCatalog, 'title'> | null>(conversationId
    ? `/api/conversations/${encodeURIComponent(conversationId)}/trial` : null);
  const trialCatalog = trial.data?.title ? trial.data : null;
  const isTrial = Boolean(conversationId ? trialCatalog : trialCase);
  const ragGroups = useResource<Collection[]>(isTrial ? null : retrievalPath + '/collections', version);
  const knowledgeMount: MountProps = {
    scope: ragScope ?? 'auto', ids: collectionIds ?? [], groups: ragGroups.data ?? [],
    loading: ragGroups.loading, error: ragGroups.error, trial: isTrial,
    disabled: !composerState.ready || Boolean(composerState.record?.deleted || composerState.record?.pending || researchMode),
    onChange: (scope, ids) => composerSession.edit({
      ragScope: scope === 'auto' ? undefined : scope,
      collectionIds: scope === 'collections' ? ids : undefined,
    }),
  };
  const researchGoalInvalid = Boolean(researchMode && Array.from(content.trim()).length > 2000);
  const edit = <K extends keyof DraftData>(key: K, value: DraftData[K]) => composerSession.edit({ [key]: value });
  const setContent = (value: string) => edit('content', value);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  function organizeKnowledge() {
    const instruction = '请将相关讨论或材料整理成知识库文章。';
    if (!content.startsWith(instruction)) {
      setContent(content ? instruction + '\n\n' + content : instruction);
    }
    messageInput.current?.focus();
  }
  function selectResearchMode(value: true | undefined) {
    edit('researchMode', value);
    messageInput.current?.focus();
  }
  function researchChanged(next: ResearchTask) {
    setControlledResearch((previous) => previous?.id === next.id && isNewerResearchTask(previous, next) ? previous : next);
    refresh();
  }
  const setSelected = (value: string[]) => edit('selected', value);
  const completed = useRef<string | null>(null);
  useEffect(() => {
    const row = composerState.record;
    const result = composerState.completed;
    if (result && completed.current !== result.id) {
      completed.current = result.id;
      refresh();
      if (result.followup && result.followup.nodeId === followupId && result.followup.revisionId === followupRevision) {
        clearFollowup();
      }
      if (result.intent === 'materials') navigate(`/sources?conversation_id=${encodeURIComponent(result.conversationId)}`, { state: { openImport: true } });
      else if (conversationId !== result.conversationId) navigate(`/chat/${result.conversationId}`, { replace: true });
      return;
    }
    if (conversationId || !row || row.deleted) return;
    if (row.conversationId && !row.pending) {
      navigate(`/chat/${row.conversationId}`, { replace: true });
    } else if (row.scope.startsWith('new:') && searchParams.get('draft') !== row.scope.slice(4)) {
      const next = new URLSearchParams(searchParams);
      next.set('draft', row.scope.slice(4));
      setSearchParams(next, { replace: true });
    }
  }, [composerState.record, composerState.completed, conversationId, navigate, refresh, searchParams, setSearchParams,
    followupId, followupRevision, clearFollowup]);
  const scrollArea = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const messages = useMessageHistory(conversationId, version, anchor, scrollArea, following);
  const runs = usePagedResource<Run>(
    conversationId
      ? `/api/runs/page?conversation_id=${conversationId}&roots_only=true&exclude_kind=evolution_review`
      : null,
    version,
    true,
  );
  const running = useResource<CollectionPage<Run>>(
    conversationId
      ? `/api/runs/page?conversation_id=${conversationId}&roots_only=true&status=running&exclude_kind=evolution_review`
      : null,
    version,
  );
  // 与分页历史分开读取，刷新历史时不能卸载等待中的 SSE 并反复重播旧事件。
  const waitingChildren = useResource<CollectionPage<Run>>(
    conversationId
      ? `/api/runs/page?conversation_id=${conversationId}&roots_only=true&status=waiting_children&exclude_kind=evolution_review`
      : null,
    version,
  );
  const paused = useResource<CollectionPage<Run>>(
    conversationId
      ? `/api/runs/page?conversation_id=${conversationId}&roots_only=true&status=paused&exclude_kind=evolution_review`
      : null,
    version,
  );
  const materials = useResource<Source[]>(
    conversationId
      ? `/api/sources?conversation_id=${encodeURIComponent(conversationId)}`
      : '/api/sources',
    version,
  );
  const capabilities = useResource<{
    levels: string[];
    default_level: string | null;
    can_disable: boolean;
    note: string;
  }>('/api/model-capabilities', version);
  const drafts = usePagedResource<ChangeSet>(
    conversationId ? `/api/changesets/page?conversation_id=${conversationId}` : null,
    version,
  );
  const historyArea = useRef<HTMLDivElement>(null);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  async function copyMessage(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      // 忽略剪贴板不可用环境
    }
  }
  const toBottom = useCallback(() => {
    const area = scrollArea.current;
    if (area) area.scrollTop = area.scrollHeight;
    following.current = true;
    setAwayFromBottom(false);
  }, []);
  useEffect(() => {
    following.current = !anchor;
    const frame = requestAnimationFrame(() => { if (!anchor) toBottom(); });
    return () => cancelAnimationFrame(frame);
  }, [conversationId, anchor, toBottom]);
  useEffect(() => {
    // 流式内容增长时只跟随已在底部的读者，不把正在翻看旧消息的人拉回去。
    const update = () => {
      if (following.current) toBottom();
    };
    const frame = requestAnimationFrame(update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (historyArea.current) observer?.observe(historyArea.current);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [messages.data, toBottom]);
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [savedSettings, setSavedSettings] = useState<{
    id: string;
    value: ConversationSettings;
  } | null>(null);
  const defaults = useResource<{
    permission_mode: string;
    reasoning_effort: string;
    revision: number;
  }>(
    conversationId ? `/api/conversations/${conversationId}/runtime-settings` : null,
    `${version}:${settingsVersion}`,
  );
  const [settingBusy, setSettingBusy] = useState(false);
  const currentSettings =
    savedSettings &&
    savedSettings.id === conversationId &&
    savedSettings.value.revision >= (defaults.data?.revision ?? -1)
      ? savedSettings.value
      : defaults.data;
  const chosenReasoning = conversationId
    ? (currentSettings?.reasoning_effort ?? 'default')
    : reasoning;
  const chosenPermission = conversationId
    ? (currentSettings?.permission_mode ?? 'ask')
    : permission;
  async function changeSetting(field: 'permission_mode' | 'reasoning_effort', value: string) {
    if (archived || checkingArchive) return;
    if (!conversationId) {
      if (field === 'permission_mode') edit('permission', value);
      else edit('reasoning', value);
      return;
    }
    if (!currentSettings || settingBusy) return;
    setSettingBusy(true);
    setError('');
    try {
      const saved = await send<ConversationSettings>(
        `/api/conversations/${conversationId}/runtime-settings`,
        { expected_revision: currentSettings.revision, [field]: value },
        'PATCH',
      );
      setSavedSettings({ id: conversationId, value: saved });
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
      refresh();
    } finally {
      setSettingBusy(false);
      setSettingsVersion((value) => value + 1);
    }
  }
  const [operationBusy, setBusy] = useState(false);
  const busy = operationBusy || composerState.busy;
  const [error, setError] = useState('');
  const pendingFork = useRef(new Map<string, string>());
  const forkInFlight = useRef(false);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<{ id: string; message: string }>();
  const onChanged = useCallback(() => refresh(), [refresh]);

  async function chooseProject(id: string | null) {
    if (conversationId || busy || archived || id === projectId) return;
    setBusy(true);
    setError('');
    try {
      await composerSession.setProject(id);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function restoreConversation() {
    if (!conversationId || busy) return;
    setBusy(true);
    setError('');
    try {
      const restored = await patchConversation(conversationId, { archived: false });
      setEditedConversation({ observed: listedConversation, value: restored });
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function forkFromMessage(id: string) {
    if (!conversationId || forkInFlight.current) return;
    // 未知结果沿用同一条消息的请求键，服务端可返回原分支。成功后下一次点击是新分支。
    const key = pendingFork.current.get(id) ?? crypto.randomUUID();
    pendingFork.current.set(id, key);
    forkInFlight.current = true;
    setForking(true);
    setForkError(undefined);
    try {
      const branch = await forkConversation(conversationId, { up_to_message_id: id, request_key: key });
      pendingFork.current.delete(id);
      refresh();
      if (activeConversation.current === conversationId) navigate(`/chat/${encodeURIComponent(branch.id)}`);
    } catch (failure) {
      if (failure instanceof ApiError && [400, 404, 409, 422].includes(failure.status)) pendingFork.current.delete(id);
      setForkError({ id, message: messageOf(failure) });
    } finally {
      forkInFlight.current = false;
      setForking(false);
    }
  }

  async function manageMaterials() {
    if (busy || settingBusy || archived || checkingArchive) return;
    if (!conversationId && trialCase) {
      setError('发送试用问题后可追加材料，也可以先退出试用。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (conversationId) {
        await composerSession.flush();
        navigate(`/sources?conversation_id=${encodeURIComponent(conversationId)}`, { state: { openImport: true } });
      } else await composerSession.submit('materials');
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  const pausedRun = (paused.data?.items ?? []).find((run) => run.kind === 'agent' && run.status === 'paused' && !run.cancel_requested)
    ?? runs.data.find((run) => run.kind === 'agent' && run.status === 'paused' && !run.cancel_requested);
  const [abandonRun, setAbandonRun] = useState<Run | null>(null);
  const guidanceTooLong = Boolean(pausedRun && Array.from(content.trim()).length > 20000);
  const submitDisabled =
    busy ||
    archived ||
    checkingArchive ||
    (!pausedRun && (settingBusy || Boolean(conversationId && (!defaults.data || defaults.loading || paused.loading)))) ||
    !content.trim() ||
    (pausedRun ? guidanceTooLong : loadingFollowup || researchGoalInvalid || Boolean(researchMode && researchBound)) ||
    !composerState.ready ||
    (!composerState.persisted && !composerState.saving) ||
    Boolean(composerState.storageError) ||
    Boolean(composerState.record?.pending) ||
    Boolean(composerState.record?.deleted) ||
    Boolean(composerState.record?.conflicts.length);

  async function submit() {
    if (submitDisabled) return;
    setBusy(true);
    setError('');
    try {
      following.current = true;
      if (pausedRun) {
        await composerSession.submit('guidance', '', undefined, { runId: pausedRun.id, generation: pausedRun.generation });
        return;
      }
      composerSession.edit({ reasoning: chosenReasoning, permission: chosenPermission });
      const context = followupNode
        ? [
          '【追问地图议题】', '节点 ID：' + followupNode.id, '主题：' + followupNode.question,
          '状态：' + (nodeStatuses[followupNode.status] ?? followupNode.status),
          '结论：' + (followupNode.conclusion || '尚无结论'),
        ].join('\n') : '';
      await composerSession.submit(researchMode ? 'research' : 'send', context,
        followupNode ? { nodeId: followupNode.id, revisionId: followupRevision } : undefined);
      if (researchMode) refresh();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  // 分别查询 running/waiting 时，任务可能正处于两次响应之间的 queued 阶段。
  // 过滤后台 evolution_review 复盘运行，避免覆盖主回答的工具时间线与失败状态。
  const userRuns = (pausedRun && !runs.data.some((run) => run.id === pausedRun.id) ? [pausedRun, ...runs.data] : runs.data)
    .filter((run) => !['evolution_review', 'conversation_fork'].includes(run.kind));
  const interactiveRuns = archived || checkingArchive ? [] : userRuns;
  const runsById = useMemo(
    () => new Map(runs.data.map((item) => [item.id, item])),
    [runs.data],
  );
  const active =
    running.data?.items?.find((run) => run.kind !== 'evolution_review') ??
    waitingChildren.data?.items?.find((run) => run.kind !== 'evolution_review') ??
    userRuns.find((run) => ['running', 'waiting_children'].includes(run.status)) ??
    (pausedRun ? undefined : userRuns.find((run) => run.status === 'queued'));
  const guideTarget =
    pausedRun ??
    (active?.kind === 'agent' && active.status !== 'queued' ? active : undefined) ??
    userRuns.find(
      (run) =>
        run.kind === 'agent' &&
        (['paused', 'waiting_input'].includes(run.status) ||
          (run.status === 'interrupted' && run.outcome.kind === 'waiting_approval')),
    );
  const hasQueued = userRuns.some((run) => run.status === 'queued');
  const latestExecution = userRuns.find((run) => run.kind !== 'research_start' && run.outcome.kind !== 'guidance');
  const activeResearch = guideTarget?.input?.research;
  const workingElsewhere = researchTask && activeResearch?.task_id === researchTask.id
    && activeResearch.branch_id !== (researchTask.write_branch_id ?? researchTask.main_branch_id);
  const lastReplies = new Map(messages.data?.filter((message) => message.role === 'assistant')
    .map((message) => [message.run_id, message.id]));
  const pending =
    drafts.data?.filter((draft) => ['draft', 'approved'].includes(draft.status)) ?? [];
  const detailClass = 'inline-flex items-center rounded-full border border-line bg-white px-2.5 py-0.5 text-[11px] font-medium text-control transition-colors hover:bg-canvas hover:text-ink hover:no-underline';
  const timeLabel = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const exception = (run: Run) => terminal(run.status) && run.status !== 'completed' && <p className="m-0 text-xs text-danger">
    <Badge status={run.status} /> {run.stop_reason}
  </p>;
  function detail(runId: string) {
    return <Link to={`/runs/${runId}`} state={returnToChat} className={detailClass}>任务详情</Link>;
  }
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
    {hasResearchTab && <div className="flex shrink-0 gap-1 border-b border-line bg-white px-3 py-1.5" role="tablist" aria-label="工作区标签页"
      inert={narrow && Boolean(shownEvidence)}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).getAttribute('role') !== 'tab' || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        selectResearchTab(event.key === 'Home' ? false : event.key === 'End' ? true : !showResearch);
      }}>
      <button type="button" ref={conversationTab} role="tab" id={`${tabId}-chat`} aria-controls={`${tabId}-chat-panel`}
        aria-selected={!showResearch} tabIndex={showResearch ? -1 : 0} data-active={!showResearch || undefined}
        className="evidence-tab flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs" onClick={() => selectResearchTab(false)}>
        <MessageSquare size={14} aria-hidden="true" /> 会话
      </button>
      <div data-active={showResearch || undefined} className="evidence-tab flex items-center rounded-lg">
        <button type="button" ref={openedResearchTab} role="tab" id={`${tabId}-research`} aria-controls={`${tabId}-research-panel`}
          aria-selected={Boolean(showResearch)} tabIndex={showResearch ? 0 : -1}
          className="flex items-center gap-1.5 rounded-lg py-1.5 pl-2.5 pr-1 text-xs" onClick={() => selectResearchTab(true)}>
          <FlaskConical size={14} aria-hidden="true" /> 研发任务
        </button>
        <button type="button" className="mr-1 rounded-md p-1 text-control hover:bg-sidebar" aria-label="关闭研发任务标签"
          onClick={closeResearchTab}><X size={13} aria-hidden="true" /></button>
      </div>
    </div>}
    <div className="relative flex min-h-0 w-full flex-1 overflow-hidden">
    <div className={`chat-page min-h-0 min-w-0 flex-1 flex-col ${showResearch ? 'hidden' : 'flex'}`}
      role={hasResearchTab ? 'tabpanel' : undefined} id={`${tabId}-chat-panel`} aria-labelledby={hasResearchTab ? `${tabId}-chat` : undefined}
      inert={showResearch || (narrow && Boolean(shownEvidence))}>
      <div
        className="chat-scroll scrollbar-subtle min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges]"
        ref={scrollArea}
        onScroll={() => {
          const area = scrollArea.current;
          if (!area) return;
          const away = area.scrollHeight - area.scrollTop - area.clientHeight > 80;
          following.current = !away;
          setAwayFromBottom(away);
        }}
      >
        <div
          className={`chat-content mx-auto w-full max-w-[1168px] px-11 pt-[35px] pb-6 max-lg:px-7 max-lg:pt-7 max-md:px-4 max-md:pt-3 ${conversationId ? '' : 'flex min-h-full flex-col justify-center'}`}
          ref={historyArea}
        >
          <div className={`conversation mx-auto w-full max-w-[840px] ${conversationId ? '' : 'flex min-h-0 flex-col'}`}>
            {!conversationId && (
              <h1 className="m-0 text-center text-[clamp(1.55rem,3.2vw,2.1rem)] leading-tight font-semibold">今天想研究什么？</h1>
            )}
            <ErrorBox
              message={
                messages.error ||
                running.error ||
                waitingChildren.error ||
                runs.error ||
                drafts.error ||
                defaults.error ||
                error
              }
            />
            {messages.loading && !messages.data && <Loading />}
            {messages.notice && <p role="status" className="text-center text-xs text-muted">{messages.notice}</p>}
            {messages.older && <div className="mb-4 text-center"><Button className="button-quiet text-xs" disabled={messages.loading}
              onClick={() => void messages.loadOlder()}>加载更早的消息</Button></div>}
            {conversationId && messages.data?.length === 0 && (
              <Empty title="这段对话还没有消息">{archived ? '恢复会话后可以继续对话。' : '在下方写下问题，或关联材料开始整理。'}</Empty>
            )}
            {messages.data?.map((message) => {
              const run = runsById.get(message.run_id);
              const outputs = run?.output_counts;
              const replyTime = run?.finished_at ?? run?.created_at ?? message.created_at;
              return message.role === 'user' ? (
                <article
                  className="message user mt-4 mb-5 flex flex-col items-end"
                  key={message.id}
                  data-message-id={message.id}
                  aria-label={anchor === message.id ? '搜索命中的消息' : undefined}
                >
                  <div className="max-w-[82%] rounded-[20px] border border-line bg-[#fafafa] px-4 py-2.5 text-sm leading-relaxed text-ink shadow-[0_1px_2px_rgba(15,23,42,0.04)] max-md:max-w-[92%] [&_.markdown]:text-sm [&_.markdown]:leading-[1.7] [&_.markdown_p:last-child]:mb-0">
                    <Markdown text={message.content} onOpenEvidence={openEvidence} />
                  </div>
                  <div className="message-label mt-1.5 mr-1 flex items-center gap-2 text-[11px] text-muted">
                    {run?.outcome.kind === 'guidance' && <StatusPill tone="success">补充约束</StatusPill>}
                    <span>
                      {new Date(message.created_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    <button
                      type="button"
                      aria-label="复制消息"
                      title="复制消息"
                      onClick={() => void copyMessage(message.id, message.content)}
                      className="inline-flex cursor-pointer items-center rounded p-0.5 text-muted hover:bg-[#f3f4f6] hover:text-ink"
                    >
                      {copiedId === message.id ? (
                        <Check size={13} className="text-brand" aria-hidden="true" />
                      ) : (
                        <Copy size={13} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </article>
              ) : (
                <article
                  className="message assistant mt-[15px] mb-6.5 py-3 [&_.markdown]:text-sm"
                  key={message.id}
                  data-message-id={message.id}
                  aria-label={anchor === message.id ? '搜索命中的消息' : undefined}
                >
                  <div className="message-label mb-2.5 text-xs font-semibold text-brand">研发助手</div>
                  {message.run_id && active?.id !== message.run_id && runsById.get(message.run_id)?.kind !== 'conversation_fork' && (
                    <RunProcessTrace runId={message.run_id} run={runsById.get(message.run_id)} />
                  )}
                  <Markdown text={message.content} onOpenEvidence={openEvidence} />
                  {outputs && lastReplies.get(message.run_id) === message.id && <RunOutputSummaryCard runId={message.run_id} counts={outputs} showDetails={false} />}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-muted" aria-label="回复操作">
                    <button type="button" title="复制回复" aria-label="复制回复"
                      className="grid size-7 cursor-pointer place-items-center rounded-lg border border-line hover:bg-[#f3f4f6] hover:text-ink"
                      onClick={() => void copyMessage(message.id, message.content)}>
                      {copiedId === message.id
                        ? <Check size={14} strokeWidth={1.75} className="text-brand" aria-hidden="true" />
                        : <Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                    </button>
                    <button type="button" title="分支到新聊天" aria-label="分支到新聊天" disabled={forking}
                      className="grid size-7 cursor-pointer place-items-center rounded-lg border border-line hover:bg-[#f3f4f6] hover:text-ink disabled:opacity-45"
                      onClick={() => void forkFromMessage(message.id)}>
                      <GitFork size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                    {message.run_id && detail(message.run_id)}
                    <time className="ml-1 text-[11px]" dateTime={replyTime}>{timeLabel(replyTime)}</time>
                  </div>
                  {lastReplies.get(message.run_id) === message.id && run && exception(run)}
                  {forkError?.id === message.id && <ErrorBox message={forkError.message} />}
                </article>
              );
            })}
            {messages.newer && <div className="my-4 text-center"><Button className="button-quiet text-xs" disabled={messages.loading}
              onClick={() => void messages.loadNewer()}>加载更新的消息</Button></div>}
            {!archived && !checkingArchive && active && <LiveRunPanel key={active.id} initial={active} onChanged={onChanged}
              variant={active.kind === 'agent' && !active.input?.research && active.status !== 'waiting_children'
                ? 'inline' : 'card'} onOpenEvidence={openEvidence} />}
            {interactiveRuns
              // waiting_input 且下方已有补问交互卡时，不再在上方重复画一张白色任务卡。
              .filter((run) => run.status === 'paused' || (run.status === 'waiting_input' && (!run.question_count || Boolean(run.outcome.answer))))
              .map((run) => (
                <section
                  className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5"
                  key={run.id}
                >
                  <div className="row flex items-center gap-3 between justify-between">
                    <span>
                      <Badge status={run.status} /> {runTitle(run, 80)}
                    </span>
                    <RunPauseControl run={run} onChanged={refresh} />
                  </div>
                  <p className="muted text-muted small text-xs">
                    进展已保留。<Link to={`/runs/${run.id}`}>查看详情或取消</Link>
                  </p>
                  {run.outcome.answer && <Markdown text={run.outcome.answer} onOpenEvidence={openEvidence} />}
                </section>
              ))}
            {interactiveRuns
              .filter((run) => run.question_count)
              .map((run) => (
                <RunQuestions
                  key={`questions-${run.id}`}
                  run={run}
                  refreshKey={version}
                  onChanged={refresh}
                />
              ))}
            {interactiveRuns
              .filter((run) => run.child_count)
              .map((run) => (
                <RunChildren
                  key={`children-${run.id}`}
                  run={run}
                  refreshKey={version}
                  onChanged={refresh}
                />
              ))}
            {interactiveRuns
              .filter(
                (run) =>
                  ['waiting_approval', 'execution_unknown'].includes(run.outcome.kind ?? '') &&
                  ['interrupted', 'paused'].includes(run.status),
              )
              .map((run) => (
                <div key={run.id}>
                  <ExecutionApprovals run={run} refreshKey={version} onChanged={refresh} />
                </div>
              ))}
            {interactiveRuns
              .filter((run) => run.status === 'queued' && run.id !== active?.id)
              .map((run) => (
                <div className="my-2.5 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2 text-xs" key={run.id}>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <StatusPill>排队中</StatusPill>
                    <Link className="truncate font-medium text-ink" to={`/runs/${run.id}`} state={returnToChat}>{runTitle(run, 80)}</Link>
                  </div>
                  <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                  {guideTarget && (
                    <Button
                      className="button-secondary button-compact border-[#cde0d8] bg-[#eef5f2] text-xs text-brand"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError('');
                        try {
                          await send(`/api/runs/${run.id}/guide`, {
                            target_root_id: guideTarget.id,
                            target_generation: guideTarget.generation,
                          });
                          refresh();
                        } catch (error) {
                          setError(messageOf(error));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      立即引导当前任务
                    </Button>
                  )}
                  <Button
                    className="button-secondary button-compact text-xs"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setError('');
                      try {
                        await send(`/api/runs/${run.id}/cancel`, {});
                        refresh();
                      } catch (error) {
                        setError(messageOf(error));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    取消排队
                  </Button>
                  </div>
                </div>
              ))}
            {userRuns
              .filter((run) => run.outcome.kind === 'guidance' && !messages.data?.some((message) => message.run_id === run.id))
              .map((run) => (
                <p className="muted text-muted small text-xs" key={run.id}>
                  已转为引导 ·{' '}
                  <Link to={`/runs/${run.outcome.target_root_id}`}>查看投递记录</Link>
                </p>
              ))}
            {!active && latestExecution && !lastReplies.has(latestExecution.id) && terminal(latestExecution.status) &&
              <div className="mt-2.5 mb-5 flex flex-wrap items-center gap-2 text-xs">
                {exception(latestExecution)}
                {latestExecution.outcome.kind === 'draft_ready' && <RunOutcome run={latestExecution} refreshKey={version} />}
                {detail(latestExecution.id)}
              </div>}
            {pending.map((draft) => (
              <Link
                className="draft-link my-3.5 flex items-center gap-[15px] rounded-lg border border-[#d8e1d0] bg-[#f8faf1] px-5 py-4.5 text-[#52673f] [&>span:nth-child(2)]:flex-1 [&_strong]:block [&_small]:mt-1 [&_small]:block [&_small]:text-[11px] [&_small]:text-[#879375] [&>span:last-child]:text-xs"
                to={`/knowledge/reviews/${draft.id}`}
                state={returnToChat}
                key={draft.id}
              >
                <FileText size={20} />
                <span>
                  <strong>{draft.operations[0]?.title || '知识维护草稿'}</strong>
                  <small>{draft.operations.length} 篇文章 · 等待你的选择</small>
                </span>
                <span>审阅 →</span>
              </Link>
            ))}
            {drafts.next && (
              <Button
                className="quiet button-quiet"
                disabled={drafts.loading}
                onClick={drafts.loadMore}
              >
                加载更多会话变更
              </Button>
            )}
            {runs.next && (
              <Button
                className="quiet button-quiet"
                disabled={runs.loading}
                onClick={runs.loadMore}
              >
                加载更多会话任务
              </Button>
            )}
          </div>
        </div>
      </div>
      <div className="composer-dock relative mx-auto w-full max-w-[928px] shrink-0 px-11 pt-3 max-lg:max-w-[896px] max-lg:px-7 max-md:px-2.5">
        {(awayFromBottom || messages.newer) && (
          <Button
            type="button"
            className="scroll-to-bottom absolute top-[-39px] left-[calc(50%_-_18px)] z-[4] size-9 rounded-full p-0 shadow-[0_3px_12px_rgba(15,23,42,0.1)] secondary button-secondary"
            aria-label="回到最新消息"
            onClick={() => { if (messages.newer) void messages.latest(); else toBottom(); }}
          >
            <ArrowDown size={19} />
          </Button>
        )}
        {archived && conversationId ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-sidebar px-3.5 py-2.5 text-xs">
            <span role="status" className="flex items-center gap-2 text-control">
              <Archive size={15} strokeWidth={1.75} aria-hidden="true" /> 该会话已归档，当前仅支持只读浏览
            </span>
            <div className="flex flex-wrap items-center gap-1">
              <Button type="button" className="button-secondary rounded-full text-xs" disabled={busy}
                onClick={() => void restoreConversation()}>
                <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden="true" /> 恢复会话
              </Button>
              <Button type="button" className="button-quiet rounded-full text-xs text-danger" disabled={busy}
                onClick={() => setDeletingConversation(conversationId)}>
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" /> 永久删除
              </Button>
            </div>
            {deletingConversation === conversationId && <DeleteConversationDialog conversationId={conversationId}
              onClose={() => setDeletingConversation(undefined)} onDeleted={() => {
                setDeletingConversation(undefined);
                if (activeConversation.current === conversationId) navigate('/');
              }} />}
          </div>
        ) : <>
        {!checkingArchive && <ComposerRecovery state={composerState} session={composerSession} />}
        {abandonRun && abandonRun.conversation_id === conversationId && <Dialog title="放弃暂停并新开对话？"
          size="small" busy={busy} onClose={() => setAbandonRun(null)}
          footer={<>
            <Button type="button" variant="secondary" onClick={() => setAbandonRun(null)}>返回</Button>
            <Button type="button" disabled={busy} onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await send(`/api/runs/${abandonRun.id}/cancel`, {});
                setAbandonRun(null);
                refresh();
                if (activeConversation.current === conversationId) navigate('/');
              } catch (failure) {
                setAbandonRun(null);
                setError(messageOf(failure));
              } finally { setBusy(false); }
            }}>停止并新开对话</Button>
          </>}>
          <p className="m-0 text-sm text-control">将停止这次暂停的运行。原会话保留消息和草稿。</p>
        </Dialog>}
        {followupId && <div className="mb-2 flex min-w-0 items-center gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3 py-1.5 text-xs text-brand">
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {followupNode ? '追问地图议题：' + followupNode.question : loadingFollowup ? '正在读取地图议题…' : '无法读取该地图议题'}
          </span>
          <Button type="button" className="button-secondary button-compact shrink-0" aria-label="移除地图追问锚点"
            disabled={Boolean(composerState.record?.pending)} onClick={clearFollowup}><X size={13} /></Button>
        </div>}
        {conversationId && trialCatalog && <p className="my-2 text-xs text-control" role="status">试用资料 · {trialCatalog.title}</p>}
        {!conversationId && trialCase && <div className="flex items-center gap-2 text-xs text-control">
          <span>当前草稿仍关联试用资料</span>
          <Button type="button" className="button-quiet text-xs" disabled={busy || Boolean(composerState.record?.pending)}
            onClick={() => edit('trialCase', undefined)}>退出试用</Button>
        </div>}
        {(() => {
          const showProjectPicker = !conversationId;
          const showResearchLip = Boolean(!checkingArchive && researchTask);
          const hasComposerTray = showProjectPicker || showResearchLip;
          return (
            <div className={hasComposerTray ? 'rounded-[22px] border border-line bg-[#f4f5f6] p-1.5' : ''}>
              <ErrorBox message={(showProjectPicker ? projectDirectory.error : '') || summaries.error} />
              {hasComposerTray && (
                <div className="flex flex-wrap items-center gap-2 px-2.5 py-1.5 max-md:px-1">
                  {showProjectPicker && <ComposerProjectPicker key={composerState.record?.scope ?? 'new'} projectId={projectId} projects={projectOptions}
                    disabled={busy || projectDirectory.loading || !composerState.ready
                      || !composerState.record || Boolean(composerState.record.pending || composerState.record.deleted)}
                    onSelect={(id) => void chooseProject(id)} onCreated={(project) => {
                      setCreatedProject({ value: project, observed: projectDirectory.data });
                      refresh();
                      void chooseProject(project.id);
                    }} />}
                  {showResearchLip && researchTask && <ResearchDockLip ref={strip} key={researchTask.id} task={researchTask}
                    isRunning={Boolean(active && active.status === 'running')} trial={isTrial}
                    workingElsewhereBranch={workingElsewhere ? (activeResearch?.branch_name ?? '原分支') : null}
                    onOpenPanel={() => selectResearchTab(true)} onChanged={researchChanged} />}
                </div>
              )}
              <form
                className={`composer relative m-0 w-full border border-line bg-white px-4 pt-3.5 pb-2.5 focus-within:border-[#cbd5e1] max-md:px-2.5 max-md:pt-3 max-md:pb-2 ${
                  hasComposerTray
                    ? 'rounded-[16px] shadow-[0_1px_4px_rgba(15,23,42,0.03)]'
                    : 'rounded-[20px] shadow-[0_2px_12px_rgba(15,23,42,0.04)]'
                }`}
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
        {!checkingArchive && pausedRun && <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3 py-2 text-xs text-brand">
          <span className="flex min-w-0 flex-1 items-center gap-1.5" role="status">
            <Pause size={14} className="shrink-0" aria-hidden="true" />
            <span><strong>任务已暂停</strong> · 发送消息将作为补充约束（Guidance）直接注入原任务并自动恢复执行</span>
          </span>
          <Button type="button" variant="secondary" compact disabled={busy} onClick={() => setAbandonRun(pausedRun)}>
            放弃暂停，改开新任务
          </Button>
        </div>}
          {!checkingArchive && !researchMode && <MountedKnowledgeChips {...knowledgeMount} />}
          {guidanceTooLong && <p role="alert" className="my-1 text-xs text-danger">补充约束最多 20000 字，当前输入已保留。</p>}
          <label className="sr-only" htmlFor="message">
            发送给研发助手的消息
          </label>
          <textarea
            ref={messageInput}
            id="message"
            className="min-h-16 max-h-[min(260px,30dvh)] resize-y border-0 p-0 text-[15px] placeholder:text-[#9ca3af] focus:outline-none"
            placeholder={researchMode ? '写下研发目标、范围或要验证的问题…' : '提出问题，或描述你想研究的目标…'}
            rows={3}
            disabled={checkingArchive || !composerState.ready || composerState.record?.deleted}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(event) => {
              // Enter 直接发送，Shift+Enter 换行；中文输入法选字期间（isComposing / keyCode 229）不误发送。
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.altKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                if (!submitDisabled) void submit();
              }
            }}
          />
          {researchGoalInvalid && <p role="alert" className="my-1 text-xs text-danger">研发目标最多 2000 字，当前输入已保留。</p>}
          {researchMode && researchBound && <p className="my-1 text-xs text-control">此会话已有研发任务。你可以查看简报，或关闭研发模式继续普通对话。</p>}
          {!checkingArchive && <ComposerControls
            conversationId={conversationId}
            snapshotEligible={Boolean(conversationId && messages.data?.length)}
            trial={isTrial}
            knowledgeMount={knowledgeMount}
            onViewResearch={researchTask ? () => selectResearchTab(true) : undefined}
            researchLoading={research.loading}
            onActivateResearch={!researchBound && !researchMode && composerState.ready && !composerState.record?.pending
              ? () => selectResearchMode(true) : undefined}
            onCloseResearch={() => selectResearchMode(undefined)}
            researchMode={Boolean(researchMode)}
            onManageMaterials={() => void manageMaterials()}
            onOrganizeKnowledge={organizeKnowledge}
            composerReady={composerState.ready && !composerState.record?.deleted}
            permission={chosenPermission}
            model={model}
            modelEnabled={modelEnabled}
            reasoning={chosenReasoning}
            settingBusy={settingBusy || Boolean(conversationId && !defaults.data)}
            changeSetting={(field, value) => void changeSetting(field, value)}
            capabilities={capabilities.data}
            mode={mode}
            setMode={(value) => edit('mode', value)}
            knowledgeOnly={knowledgeOnly}
            browserMode={browserMode}
            setBrowserMode={(value) => edit('browserMode', value)}
            setKnowledgeOnly={(value) => edit('knowledgeOnly', value)}
            delegation={delegation}
            setDelegation={(value) => edit('delegation', value)}
            materials={materials.data ?? []}
            selected={selected}
            setSelected={setSelected}
            busy={busy}
            disabled={submitDisabled}
            context={
              conversationId ? (
                <ContextUsage
                  key={conversationId}
                  conversationId={conversationId}
                  active={Boolean(active) || hasQueued}
                  version={version}
                  onChanged={refresh}
                />
              ) : null
            }
          />}
        </form>
            </div>
          );
        })()}
        </>}
      </div>
    </div>
    {hasResearchTab && researchTask && <div role="tabpanel" id={`${tabId}-research-panel`} aria-labelledby={`${tabId}-research`}
      className={`scrollbar-subtle min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain ${showResearch ? '' : 'hidden'}`}
      inert={!showResearch || (narrow && Boolean(shownEvidence))}>
      <ResearchChatPane
        key={researchTask.id}
        task={researchTask}
        activeRun={active}
        onRunChanged={onChanged}
        onOpenChat={() => selectResearchTab(false)}
        onOpenEvidence={openEvidence}
        onChanged={researchChanged}
      />
    </div>}
    {shownEvidence && currentEvidence && <ChatEvidencePane tabs={currentEvidence.tabs} active={shownEvidence} narrow={narrow}
      onActivate={(active) => setEvidenceView({ ...currentEvidence, active })} onClose={closeEvidence}
      onReturn={() => {
        setEvidenceView({ ...currentEvidence, narrowVisible: false });
        restoreCitationFocus(shownEvidence);
      }} />}
    </div>
    </div>
  );
}
