import { useImageEditor } from './images/useImageEditor';
import type { DraftImage, VisionLimits } from './images/attachments';
import type { CompanionRefresh } from './preview/CompanionFrame';
import { MaterialCatalog } from './preview/MaterialCatalog';
import { Button } from '../../shared/ui/Button';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Archive, ArchiveRestore, ArrowDown, PanelRight, Trash2, X } from 'lucide-react';
import {
  ApiError,
  messageOf,
  send,
  terminal,
  useResource,
} from '../../shared/api/api';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import type {
  Conversation,
  ConversationProject,
  Run,
  Source,
} from '../../shared/types/types';
import { useWorkspace } from '../../shared/state/workspace';
import { useActivityDirectoryIds, useApplicationActivity } from '../activity/ApplicationActivity';
import { ContextUsage } from './ContextUsage';
import type { ComposerAddon } from './ComposerControls';
import {useWriteCooldown} from './drafts/writeCooldown';
import { Composer } from './Composer';
import { ComposerProjectPicker } from './ComposerProjectPicker';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { conversationProjectsPath, forkConversation, patchConversation } from './conversationApi';
import type { useComposerDraft } from './useComposerDraft';
import { ComposerRecovery } from './ComposerRecovery';
import type { DraftData, FollowupAnchor, PendingSubmission } from './drafts/store';
import type { CompanionDirectory } from '../../shared/companion/bridge';
import { ChatFilePreview, PreviewPane, useNarrowChatPane, type PreviewActions } from './preview/PreviewPane';
import { companionHint, companionPreview, type WorkbenchCatalog, filePreview, type OpenPreview, type PreviewTabSpec } from './preview/spec';

import { type useThreadStore, type QueueItem, type ThreadSettings, type ThreadSnapshot } from './thread/threadStore';
import { TurnView, type TurnContent } from './thread/TurnView';
import { SearchChip } from './SearchChip';
import { DockApproval, DockQuestion } from './thread/DockPromptOverlay';
import { QueuedMessagesTray } from './thread/QueuedMessagesTray';
import { ComposerSession } from './drafts/session';
import { branchPreferences } from './drafts/preferences';
import { useReadVisibleTurns } from './useReadVisibleTurns';
import './thread/composer.css';

export type ChatSlots = {
  topBannerSlot?: ReactNode;
  composerAddonSlot?: { menu?: ComposerAddon[]; toolbar?: ReactNode; beforeInput?: ReactNode };
  workbenchCatalog?: WorkbenchCatalog;
  companionRequest?: { conversationId?: string; spec: PreviewTabSpec };
  companionRefresh?: CompanionRefresh;
  onWorkspaceChanged?: (directory?: CompanionDirectory) => void;
  turnFooterSlot?: (turn: TurnContent, openPreview: OpenPreview) => ReactNode;
  previewSlot?: (spec: PreviewTabSpec, actions?: PreviewActions) => ReactNode;
  composerContextSlot?: ReactNode;
  onOpenPlanDoc?: () => void;
  planSlots?: { card: ReactNode; bar: ReactNode };
  autopilotSlots?: { card: ReactNode; bar: ReactNode };
};

type Submission = {
  intent?: PendingSubmission['intent'];
  context?: string;
  followup?: FollowupAnchor;
  blocked?: boolean;
  readOnly?: boolean;
  emptyState?: string;
  notice?: ReactNode;
  placeholder?: string;
  label?: string;
  onFollowupAccepted?: (anchor: FollowupAnchor) => void;
};

export function chatActivity(snapshot?: ThreadSnapshot | null) {
  const displayedTurns = (snapshot?.turns ?? []).filter((turn) => !(turn.queued_behind && turn.status === 'queued')
    && turn.outcome?.kind !== 'withdrawn' && turn.outcome?.kind !== 'guidance');
  const active = snapshot?.turns.find((turn) => turn.id === snapshot?.active_turn_id && !turn.cancel_requested)
    ?? snapshot?.turns.find((turn) => snapshot.waiting_turn_ids.includes(turn.id) &&
      (turn.status === 'waiting_children' || turn.status === 'waiting_input') && !turn.cancel_requested);
  // 领域附属卡片只在一次运行收尾后更新，流式增量由 ThreadStore 消费。
  const latestFinished = displayedTurns.slice().reverse().find((turn) => terminal(turn.status));
  const domainRevision = latestFinished ? latestFinished.id + ':' + latestFinished.status : '';
  return { displayedTurns, active, domainRevision };
}

export function ChatShell({
  conversationId, thread, composer, model, modelEnabled, submission,
  topBannerSlot, composerAddonSlot, workbenchCatalog, companionRequest, companionRefresh, onWorkspaceChanged, turnFooterSlot, composerContextSlot, previewSlot, planSlots, onOpenPlanDoc, autopilotSlots,
}: ChatSlots & {
  conversationId?: string;
  thread: ReturnType<typeof useThreadStore>;
  composer: ReturnType<typeof useComposerDraft>;
  model?: string;
  modelEnabled?: boolean;
  submission?: Submission;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const anchor = searchParams.get('message');
  const snapshot = thread.snapshot;
  const { displayedTurns, active, domainRevision } = chatActivity(snapshot);
  const { state: composerState, session: composerSession } = composer;
  const queuedTurn = snapshot?.turns.find((turn) => turn.status === 'queued' && !turn.queued_behind);
  const runningTurn = active && ['running', 'waiting_children'].includes(active.status) ? active : undefined;
  const resumeCandidate = displayedTurns.slice().reverse().find((turn) => turn.kind === 'agent');
  const resumable = resumeCandidate && !resumeCandidate.cancel_requested && resumeCandidate.resumable !== false &&
    (resumeCandidate.status === 'paused' || (resumeCandidate.status === 'interrupted' &&
      !['waiting_approval', 'execution_unknown'].includes(resumeCandidate.outcome?.kind ?? '')))
    ? resumeCandidate : undefined;
  const location = useLocation();
  const returnToChat = returnLinkState(location, '返回对话');
  const [evidenceView, setEvidenceView] = useState<{
    conversation: string | undefined; tabs: PreviewTabSpec[]; active: string | null; visible: boolean; browsing?: boolean;
  }>({ conversation: conversationId, tabs: [], active: null, visible: false });
  const evidenceTriggers = useRef(new Map<string, HTMLElement>());
  const lastPreviewTrigger = useRef<HTMLElement>(null);
  const reopenTrigger = useRef<HTMLButtonElement>(null);
  const narrow = useNarrowChatPane();
  const currentEvidence = evidenceView.conversation === conversationId ? evidenceView :
    { conversation: conversationId, tabs: [], active: null, visible: !narrow && evidenceView.visible };
  if (currentEvidence !== evidenceView) setEvidenceView(currentEvidence);
  const shownEvidence = !currentEvidence.browsing ? currentEvidence.tabs.find(tab => tab.id === currentEvidence.active) : undefined;
  const openPreview: OpenPreview = (spec, trigger) => {
    evidenceTriggers.current.set(spec.id, trigger);
    lastPreviewTrigger.current = trigger;
    setEvidenceView((previous) => {
      const tabs = previous.conversation === conversationId ? previous.tabs : [];
      const old = tabs.find(tab => tab.id === spec.id);
      const next = old && spec.kind === 'companion' ? {
        ...spec, endpoint: old.endpoint,
        navigateRequest: { sequence: (old.navigateRequest?.sequence ?? 0) + 1, to: spec.endpoint },
      } : spec;
      return { conversation: conversationId, tabs: old ? tabs.map(t => t.id === spec.id ? next : t) : [...tabs, spec],
        active: spec.id, visible: true };
    });
  };
  const handled = useRef<typeof companionRequest>(undefined);
  useLayoutEffect(() => {
    if (companionRequest && companionRequest !== handled.current && companionRequest.conversationId === conversationId && reopenTrigger.current) {
      handled.current = companionRequest;
      openPreview(companionRequest.spec, reopenTrigger.current);
    }
  });
  const openFile = (href: string, label: string, trigger: HTMLElement) => {
    const spec = filePreview(href, label);
    if (spec) openPreview(spec, trigger);
  };
  const restoreCitationFocus = (id: string) => {
    const trigger = evidenceTriggers.current.get(id) ?? lastPreviewTrigger.current;
    requestAnimationFrame(() => {
      if (activeConversation.current !== conversationId || !reopenTrigger.current?.isConnected) return;
      const target = trigger?.isConnected && !trigger.closest('[inert], .hidden, [hidden]')
        ? trigger : reopenTrigger.current ?? messageInput.current;
      target?.focus({ preventScroll: true });
    });
  };
  const closeEvidence = (id: string) => {
    const index = currentEvidence.tabs.findIndex((tab) => tab.id === id);
    const tabs = currentEvidence.tabs.filter((tab) => tab.id !== id);
    const active = currentEvidence.active === id ? tabs[Math.max(0, index - 1)]?.id ?? null : currentEvidence.active;
    setEvidenceView({ ...currentEvidence, tabs, active, visible: true, browsing: !active });
    if (!active) restoreCitationFocus(id);
    evidenceTriggers.current.delete(id);
  };
  useEffect(() => () => {
    evidenceTriggers.current.clear();
    lastPreviewTrigger.current = null;
  }, [conversationId]);
  const navigate = useNavigate();
  const { version, refresh } = useWorkspace();
  const activeConversation = useRef(conversationId);
  useEffect(() => {
    activeConversation.current = conversationId;
    return () => { activeConversation.current = undefined; };
  }, [conversationId]);
  const listedConversation = snapshot?.conversation;
  const [editedConversation, setEditedConversation] = useState<{ observed?: Conversation; value: Conversation }>();
  const currentConversation = editedConversation?.value.id === conversationId && editedConversation?.observed === listedConversation
    ? editedConversation?.value : listedConversation;
  const archived = Boolean(currentConversation?.archived_at);
  const checkingArchive = Boolean(conversationId && !currentConversation);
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
  useReadVisibleTurns(snapshot, Boolean(currentActivity?.run_unread), activityData?.checked_at, refreshActivity);
  const [deletingConversation, setDeletingConversation] = useState<string>();
  // 仅新建会话需要在输入框上方选择项目；老会话改归属走侧栏菜单或拖拽，避免多余顶栏占位。
  const projectDirectory = useResource<{ items: ConversationProject[] }>(!conversationId ? conversationProjectsPath : null, version);
  const [createdProject, setCreatedProject] = useState<{ value: ConversationProject; observed: typeof projectDirectory.data }>();
  const projects = projectDirectory.data?.items ?? [];
  const { content, selected, mode, knowledgeOnly, delegation, reasoning, permission, browserMode, deepSearch, searchFocus } = composerState.data;
  const projectId = (conversationId ? currentConversation?.project_id : composerState.record?.projectId) ?? null;
  const projectOptions = createdProject && createdProject.observed === projectDirectory.data
    && !projects.some((item) => item.id === createdProject.value.id) ? [...projects, createdProject.value] : projects;
  const edit = <K extends keyof DraftData>(key: K, value: DraftData[K]) => composerSession.edit({ [key]: value });
  const setContent = (value: string) => edit('content', value);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const [focusFor, requestFocus] = useState<string>();
  useLayoutEffect(() => {
    if (!focusFor) return;
    if (focusFor !== conversationId || archived || submission?.readOnly) requestFocus(undefined);
    else if (composerState.ready && !checkingArchive && !messageInput.current?.disabled) {
      messageInput.current?.focus();
      requestFocus(undefined);
    }
  }, [focusFor, conversationId, archived, submission?.readOnly, composerState.ready, checkingArchive]);
  const setSelected = (value: string[]) => edit('selected', value);
  const completed = useRef<string | null>(null);
  useEffect(() => {
    const row = composerState.record;
    const result = composerState.completed;
    if (result && completed.current !== result.id) {
      completed.current = result.id;
      if (conversationId !== result.conversationId || result.intent === 'research') refresh();
      if (result.followup) submission?.onFollowupAccepted?.(result.followup);
      if (result.intent === 'materials') navigate('/sources', { state: { openImport: true } });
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
    submission]);
  const scrollArea = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const materials = useResource<Source[]>(
    conversationId
      ? `/api/sources?conversation_id=${encodeURIComponent(conversationId)}`
      : '/api/sources',
    domainRevision + ':' + version,
  );
  const capabilities = useResource<{
    levels: string[];
    default_level: string | null;
    can_disable: boolean;
    note: string;
  } & VisionLimits>('/api/model-capabilities', version);
  const historyArea = useRef<HTMLDivElement>(null);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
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
  }, [snapshot?.turns, toBottom]);
  const [settingBusy, setSettingBusy] = useState(false);
  const runtimeSettings = snapshot?.conversation.runtime_settings;
  const currentSettings = runtimeSettings && {
    ...runtimeSettings, revision: runtimeSettings.revision ?? snapshot?.conversation.runtime_revision ?? 0,
  };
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
      const saved = await send<ThreadSettings>(
        `/api/conversations/${conversationId}/runtime-settings`,
        { expected_revision: currentSettings.revision, [field]: value },
        'PATCH',
      );
      thread.patch((current) => ({ ...current, conversation: { ...current.conversation, runtime_settings: saved } }));
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setSettingBusy(false);
    }
  }
  const [operationBusy, setBusy] = useState(false);
  const busy = operationBusy || composerState.busy;
  const [error, setError] = useState('');
  const pendingFork = useRef(new Map<string, string>());
  const forkInFlight = useRef(false);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<{ id: string; message: string }>();
  const [contextRevision, setContextRevision] = useState(0);
  const onContextChanged = useCallback(() => setContextRevision((revision) => revision + 1), []);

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

  async function forkFromMessage(id: string, text?: string, images:DraftImage[]=[]) {
    if (!conversationId || forkInFlight.current) return;
    // 未知结果沿用同一条消息的请求键，服务端可返回原分支。成功后下一次点击是新分支。
    const operation = JSON.stringify([id,text,images.map(i=>i.id)]);
    const key = pendingFork.current.get(operation) ?? crypto.randomUUID();
    pendingFork.current.set(operation, key);
    forkInFlight.current = true;
    setForking(true);
    setForkError(undefined);
    try {
      const branch = await forkConversation(conversationId, {
        request_key: key, ...(text === undefined ? { up_to_message_id: id } : { before_message_id: id }),
      });
      {
        const branchDraft = new ComposerSession(branch.id);
        try {
          await branchDraft.start();
          if (!branchDraft.snapshot().ready) throw new Error('无法保存分支草稿，请重试。');
          if (!branchDraft.snapshot().record?.revision) {
            branchDraft.edit({ ...branchPreferences(composerState.data),
              ...(text === undefined ? {} : { content: text, attachments:images, reasoning: chosenReasoning, permission: chosenPermission }) });
            await branchDraft.flush();
          }
          if (text !== undefined) await branchDraft.submit();
        } finally { branchDraft.stop(); }
      }
      pendingFork.current.delete(operation);
      refresh();
      if (activeConversation.current === conversationId) navigate(`/chat/${encodeURIComponent(branch.id)}`);
    } catch (failure) {
      if (failure instanceof ApiError && [400, 404, 409, 422].includes(failure.status)) pendingFork.current.delete(operation);
      setForkError({ id, message: messageOf(failure) });
      if (text !== undefined) throw failure;
    } finally {
      forkInFlight.current = false;
      setForking(false);
    }
  }

  async function manageMaterials() {
    if (busy || settingBusy || archived || checkingArchive) return;
    setBusy(true);
    setError('');
    try {
      if (conversationId) {
        await composerSession.flush();
        navigate('/sources', { state: { openImport: true } });
      } else await composerSession.submit('materials');
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  const [queueEdit, setQueueEdit] = useState<{ thread: string | undefined; itemId: string; draft: string; images:DraftImage[]; originalIds:string[] }>();
  const editing = snapshot?.active_question?.kind !== 'research_plan' && queueEdit?.thread === conversationId ? queueEdit : undefined;
  const queueEditPosition = editing ? snapshot?.queue.items.findIndex(({ id }) => id === editing.itemId) ?? -1 : -1;
  const planQuestion = snapshot?.active_question?.kind === 'research_plan' ? snapshot.active_question : null;
  const planTurn = planQuestion && snapshot?.turns.find(t => t.id === (planQuestion.root_id ?? planQuestion.run_id));
  const waitingPrompt = (!planQuestion && snapshot?.active_question) || snapshot?.active_approval;
  const [notice, setNotice] = useState('');
  const currentDraft = editing?.draft ?? content;
  const draftImages=editing?.images??composerState.data.attachments??[];
  const researchStart = !editing && submission?.intent === 'research';
  const queueImageNotice = '编辑排队消息仅支持保留或移除已有图片';
  const researchImageNotice = '发起研发专题仅支持文字，请移除待发图片或关闭研发模式';
  const imageEditor=useImageEditor({value:draftImages,scope:(composerState.record?.scope??conversationId??'new')+':'+(editing?.itemId??''),
    canAdd: !editing && !researchStart && !planQuestion, addDisabledReason: planQuestion ? '修改计划请发送文字意见。' : editing ? queueImageNotice : researchStart ? researchImageNotice : undefined,
    limits:capabilities.data,owner:conversationId??composerState.record?.conversationId,keepIds:editing?.originalIds,
    locked:busy||archived||checkingArchive||!composerState.ready||!!composerState.record?.pending||!!submission?.readOnly,
    history:displayedTurns.some(t=>t.user_message?.attachments?.length||t.items.some(i=>i.attachments?.length)),
    change:items=>{if(editing)setQueueEdit(q=>q?.itemId===editing.itemId?{...q,images:items}:q);else composerSession.edit({attachments:items});}});
  const noInput=!currentDraft.trim()&&!draftImages.length;
  const [stopRequested, setStopRequested] = useState<string>();
  const stoppedOptimistically = Boolean(runningTurn && runningTurn.id === stopRequested);
  const running = stoppedOptimistically ? undefined : runningTurn;
  const pendingSubmission = composerState.record?.pending;
  const receiptChecks = useRef(new Map<string, number>());
  const receiptAttempts = pendingSubmission ? receiptChecks.current.get(pendingSubmission.id) ?? 0 : 0;
  const recoveringReceipt = Boolean(pendingSubmission && pendingSubmission.state === 'unknown'
    && pendingSubmission.uncertain && receiptAttempts < 3);
  useEffect(() => {
    if (!pendingSubmission || !recoveringReceipt || composerState.busy) return;
    const timer = window.setTimeout(() => {
      receiptChecks.current.set(pendingSubmission.id, receiptAttempts + 1);
      void composerSession.check();
    }, 400 * 2 ** receiptAttempts);
    return () => window.clearTimeout(timer);
  }, [pendingSubmission, recoveringReceipt, composerState.busy, composerSession, receiptAttempts]);

  useEffect(() => {
    if (!editing || !snapshot || queueEditPosition >= 0) return;
    const turn = snapshot.turns.find(({ id }) => id === editing.itemId);
    const started = turn && !turn.queued_behind && turn.status !== 'queued' &&
      !['withdrawn', 'guidance'].includes(turn.outcome?.kind ?? '');
    setQueueEdit(undefined);
    if (!started) return;
    // 队首若恰好被领取，用户正在写的内容转回普通草稿。
    composerSession.edit({ content: editing.draft });
    setNotice(editing.originalIds.length ? '该消息已开始执行，已保留编辑文字。图片仍属原消息，未带入草稿。' : '该消息已开始执行');
  }, [editing, snapshot, queueEditPosition, composerSession]);
  useEffect(() => {
    if (!notice) return;
    if (waitingPrompt) {
      setNotice('');
      return;
    }
    const timeout = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice, waitingPrompt]);
  useEffect(() => {
    setNotice('');
    setStopRequested(undefined);
    setQueueEdit(undefined);
  }, [conversationId]);

  function startQueueEdit(item: QueueItem) {
    setQueueEdit({ thread: conversationId, itemId: item.id, draft: item.content,images:(item.attachments??[]).map(item=>({...item,borrowed:true})),originalIds:(item.attachments??[]).map(a=>a.id) });
    setNotice('');
    messageInput.current?.focus();
  }
  function endQueueEdit() {
    setQueueEdit(undefined);
    messageInput.current?.focus();
  }
  async function changeQueue(id: string, mode: 'edit' | 'promote' | 'withdraw') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const base = `/api/runs/${id}`;
      if (mode === 'edit' && editing) {
        const next = editing.draft.trim();
        await send(base + '/queued-message', { content: next, ...(editing.originalIds.length||editing.images.length?{attachment_ids:editing.images.map(x=>x.id)}:{}) }, 'PATCH');
        if (activeConversation.current === conversationId) endQueueEdit();
      } else if (mode === 'promote' && active) {
        await send(base + '/guide', { target_root_id: active.id, target_generation: active.generation });
        if (activeConversation.current === conversationId && editing?.itemId === id) endQueueEdit();
      } else if (mode === 'withdraw') {
        await send(base + '/queued-message', undefined, 'DELETE');
        if (activeConversation.current === conversationId && editing?.itemId === id) endQueueEdit();
      }
    } catch (failure) {
      if (activeConversation.current !== conversationId) return;
      if (failure instanceof ApiError && failure.status === 409 &&
          failure.message === '该消息已开始执行或已离开队列') {
        if (editing?.itemId === id) {
          composerSession.edit({ content: editing.draft });
          endQueueEdit();
        }
        setNotice(editing?.itemId === id && editing.originalIds.length ? '该消息已开始执行，已保留编辑文字。图片仍属原消息，未带入草稿。' : '该消息已开始执行');
      } else setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function stop(run: Run) {
    setStopRequested(run.id);
    setError('');
    try {
      await send(`/api/runs/${run.id}/cancel`, {});
    } catch (failure) {
      if (activeConversation.current !== conversationId) return;
      setStopRequested((previous) => previous === run.id ? undefined : previous);
      setError(messageOf(failure));
    }
  }

  async function resume(run: Run) {
    setBusy(true);
    setError('');
    try { await send(`/api/runs/${run.id}/resume`, { budgets: {} }); }
    catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  const cooldown = useWriteCooldown();
  const submitDisabled = (!editing && cooldown > 0) || busy || archived || checkingArchive || settingBusy ||
    (!!planQuestion && (!planTurn || draftImages.length > 0 || Array.from(currentDraft.trim()).length > 20000)) || noInput || imageEditor.busy || (draftImages.length>0 && (!imageEditor.supported || !!(editing?.images.some(i=>i.file)) || (!editing && submission?.intent==='research'))) || !composerState.ready || !composerState.record ||
    (!composerState.persisted && !composerState.saving) ||
    Boolean(composerState.record?.pending || composerState.record?.deleted) ||
    Boolean(submission?.readOnly || (!editing && submission?.blocked));

  async function submit(steer = false) {
    if (submitDisabled || (steer && (draftImages.length>0 || !running || Array.from(content.trim()).length > 20000))) return;
    if (editing) { await changeQueue(editing.itemId, 'edit'); return; }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      following.current = true;
      if (planQuestion && planTurn) {
        await composerSession.submit('guidance', '', undefined, { runId:planTurn.id, generation:planTurn.generation, direct:true, resume:planTurn.status === 'paused' }); return;
      }
      if (steer && running) {
        await composerSession.submit('guidance', '', undefined, { runId: running.id, generation: running.generation, direct: true });
        return;
      }
      composerSession.edit({ reasoning: chosenReasoning, permission: chosenPermission });
      await composerSession.submit(submission?.intent ?? 'send', submission?.context, submission?.followup,
        resumable?.status === 'paused' ? { runId: resumable.id, generation: resumable.generation } : undefined,
        currentSettings?.revision);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  const historyPosition = useRef<{ id: string; offset: number }>(undefined);
  const handledAnchor = useRef<string>(undefined);
  function loadHistory(direction: 'older' | 'newer' | 'latest') {
    const area = scrollArea.current;
    if (area && direction !== 'latest') {
      const top = area.getBoundingClientRect().top;
      const message = [...area.querySelectorAll<HTMLElement>('[data-message-id]')].find((node) => node.getBoundingClientRect().bottom > top);
      if (message?.dataset.messageId) historyPosition.current = { id: message.dataset.messageId, offset: message.getBoundingClientRect().top - top };
      following.current = false;
    } else if (direction === 'latest') {
      toBottom();
    }
    void thread.page(direction);
  }
  useLayoutEffect(() => {
    const area = scrollArea.current;
    if (!area || !snapshot) return;
    const saved = historyPosition.current;
    const anchorKey = conversationId && anchor ? conversationId + ':' + anchor : undefined;
    const target = saved?.id ?? (handledAnchor.current !== anchorKey ? anchor : null);
    const node = target ? [...area.querySelectorAll<HTMLElement>('[data-message-id]')].find((element) => element.dataset.messageId === target) : undefined;
    if (node) {
      area.scrollTop += node.getBoundingClientRect().top - area.getBoundingClientRect().top - (saved?.offset ?? area.clientHeight / 3);
      handledAnchor.current = anchorKey;
    }
    historyPosition.current = undefined;
  }, [snapshot, anchor, conversationId]);

  const queue = snapshot?.queue;
  const optimistic: TurnContent | null = pendingSubmission?.intent === 'send'
    && !running && !active && !queuedTurn && !queue?.total && pendingSubmission.state !== 'rejected'
    && !displayedTurns.some((turn) => turn.request_key === pendingSubmission.body.request_key)
    ? {
      id: pendingSubmission.body.request_key, status: 'optimistic', items: [], created_at: '', stop_reason: null,
      cancel_requested: false, outcome: {},
      user_message: { id: pendingSubmission.body.request_key, run_id: '', role: 'user', created_at: '', content: pendingSubmission.data.content,attachments:pendingSubmission.data.attachments },
    } : null;
  function collapseEvidence() {
    setEvidenceView({ ...currentEvidence, visible: false });
    restoreCitationFocus(currentEvidence.active ?? '');
  }
  const drawerToggle = <button type="button" ref={reopenTrigger} aria-label="切换右侧工作台" title="打开或收起右侧工作台"
    aria-expanded={currentEvidence.visible}
    className="ml-auto inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-white px-2.5 text-xs font-medium text-control hover:bg-[#eceef0] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#b7d4c9] aria-expanded:border-[#cde0d8] aria-expanded:bg-[#eef5f2] aria-expanded:text-brand aria-expanded:font-semibold"
    onClick={() => currentEvidence.visible ? collapseEvidence() : setEvidenceView({ ...currentEvidence, visible: true })}>
    <PanelRight size={15} aria-hidden="true" />工作台
    {!!currentEvidence.tabs.length && <span className="count-pill">{currentEvidence.tabs.length}</span>}
  </button>;
  const transcript = (
    <div className="chat-page flex min-h-0 min-w-0 flex-1 flex-col" inert={narrow && currentEvidence.visible}>
      <header className={`chat-header flex h-[46px] shrink-0 items-center gap-2.5 border-b px-4 max-md:px-3 ${conversationId ? 'border-[#f1f3f5]' : 'border-transparent'}`}>
        {currentConversation && <h1 className="m-0 truncate text-[13.5px] font-semibold">{currentConversation.title}</h1>}
        {drawerToggle}
      </header>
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
          className={`chat-content mx-auto w-full max-w-[1168px] px-9 pt-6 pb-6 max-md:px-3 max-md:pt-3.5 ${conversationId ? 'max-md:pb-14' : 'flex min-h-full flex-col justify-center'}`}
          ref={historyArea}
        >
          <div className={`conversation mx-auto flex w-full max-w-[780px] flex-col gap-[22px] ${conversationId ? '' : 'min-h-0'}`}>
            {!conversationId && (
              <h1 className="m-0 text-center text-[clamp(1.55rem,3.2vw,2.1rem)] leading-tight font-semibold">今天想研究什么？</h1>
            )}
            <ErrorBox message={thread.error} />
            {thread.loading && !snapshot && <Loading />}
            {snapshot?.older_cursor && <div className="text-center"><Button className="button-quiet text-xs" disabled={thread.loading}
              onClick={() => loadHistory('older')}>加载更早的消息</Button></div>}
            {snapshot && !displayedTurns.length && !optimistic && (
              submission?.emptyState && !archived
                ? <p className="m-0 px-3 py-5 text-center text-xs text-muted [overflow-wrap:anywhere]">{submission.emptyState}</p>
                : submission?.readOnly
                  ? <p className="m-0 px-3 py-5 text-center text-xs text-muted">这段对话还没有消息。</p>
                  : <Empty title="这段对话还没有消息">{archived ? '恢复会话后可以继续对话。' : '在下方写下问题，或关联材料开始整理。'}</Empty>
            )}
            {(optimistic ? [...displayedTurns, optimistic] : displayedTurns).map((turn) => <TurnView
              activePlanQuestionId={planQuestion?.id} onOpenPlanDoc={onOpenPlanDoc}
              key={turn.request_key || turn.id} turn={turn} anchor={anchor} onOpenFile={openFile}
              onOpenPreview={openPreview} vision={capabilities.data??undefined}
              onEdit={archived || submission?.readOnly ? undefined : forkFromMessage} onFork={forkFromMessage}
              forkBusy={forking} forkError={forkError} detailsState={returnToChat} footer={turnFooterSlot?.(turn, openPreview)} />)}
            {planQuestion && planSlots?.card}
            {!snapshot?.newer_cursor && autopilotSlots?.card}
            {snapshot?.newer_cursor && <div className="text-center"><Button className="button-quiet text-xs" disabled={thread.loading}
              onClick={() => loadHistory('newer')}>加载更新的消息</Button></div>}
          </div>
        </div>
      </div>
      <div className="composer-dock relative mx-auto w-full max-w-[836px] shrink-0 px-7 pt-2 pb-3.5 max-md:px-2.5 max-md:pt-1.5 max-md:pb-2.5">
        {(awayFromBottom || snapshot?.newer_cursor) && (
          <Button
            type="button"
            className="scroll-to-bottom absolute top-[-39px] left-[calc(50%_-_18px)] max-md:left-auto max-md:right-3 max-md:top-[-44px] z-[4] size-9 rounded-full p-0 shadow-[0_3px_12px_rgba(15,23,42,0.1)] secondary button-secondary"
            aria-label="回到最新消息"
            onClick={() => { if (snapshot?.newer_cursor) loadHistory('latest'); else toBottom(); }}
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
        {(thread.reconnecting || recoveringReceipt) && <p role="status"
          className="mb-2 rounded-xl border border-line bg-canvas px-3 py-2 text-xs text-control">
          网络波动，正在自动重连…
        </p>}
        {notice && !waitingPrompt && <p role="status" className="mb-2 rounded-xl border border-line bg-canvas px-3 py-2 text-xs text-control">{notice}</p>}
        <ErrorBox message={error} />
        {!checkingArchive && !waitingPrompt && !recoveringReceipt && !composerState.busy &&
          <ComposerRecovery state={composerState} session={composerSession} />}
        {composerContextSlot}
        {autopilotSlots?.bar}
        {planQuestion && planSlots?.bar}
        {waitingPrompt ? snapshot?.active_question ? <DockQuestion
          key={snapshot.active_question.id + ':' + snapshot.active_question.revision} question={snapshot.active_question}
          generation={snapshot.turns.find(turn => turn.id === (snapshot.active_question?.root_id ?? snapshot.active_question?.run_id))?.generation}
          paused={snapshot.turns.some((turn) => turn.id === snapshot.active_question?.run_id && turn.status === 'paused')}
          resolved={() => {
            const id = snapshot.active_question?.id;
            thread.patch((current) => current.active_question?.id === id ? { ...current, active_question: null } : current);
          }}
        /> : snapshot?.active_approval && <DockApproval key={snapshot.active_approval.id} approval={snapshot.active_approval}
          resolved={() => {
            const id = snapshot.active_approval?.id;
            thread.patch((current) => current.active_approval?.id === id ? { ...current, active_approval: null } : current);
          }}
        /> : <>
        {queue && <QueuedMessagesTray key={conversationId} queue={queue} busy={busy} editing={editing?.itemId}
          edit={startQueueEdit} promote={running ? (id) => void changeQueue(id, 'promote') : undefined}
          withdraw={(id) => void changeQueue(id, 'withdraw')} loadMore={() => void thread.page('queue')} />}
        {(() => {
          const showProjectPicker = !conversationId;
          const hasComposerTray = showProjectPicker || Boolean(topBannerSlot && !checkingArchive);
          return (
            <div className={hasComposerTray ? 'composer-tray relative rounded-[22px] border border-line bg-[#f4f5f6] p-1.5' : ''}>
              <ErrorBox message={(showProjectPicker ? projectDirectory.error : '')} />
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
                  {!checkingArchive && topBannerSlot}
                </div>
              )}
              <Composer
                withBanner={hasComposerTray}
                cooldown={editing ? 0 : cooldown}
                input={messageInput}
                images={imageEditor} researchStart={researchStart} value={currentDraft}
                readOnly={Boolean(submission?.readOnly || checkingArchive || !composerState.ready || composerState.record?.deleted)}
                submitDisabled={submitDisabled}
                queueEditPosition={queueEditPosition}
                editing={Boolean(editing)}
                placeholder={editing ? '修改排队消息后按 Enter 原地保存…'
                  : planQuestion ? '直接告诉我想怎样修改计划…' : running ? 'Enter 加入排队；点右侧「插话」立即引导…'
                  : resumable ? '输入新要求，或点击右下角继续任务…'
                  : submission?.placeholder ?? '提出问题，或描述你想研究的目标…'}
                beforeInput={!checkingArchive && (composerAddonSlot?.beforeInput || knowledgeOnly || deepSearch || browserMode ||
                  !delegation || composerState.data.staleCollectionIds?.length) ? <>
                  {composerAddonSlot?.beforeInput}
                  {!!composerState.data.staleCollectionIds?.length && <span className="capability-chip border-[#f3c8c4] bg-[#fdf2f2] text-danger">
                    {composerState.data.ragScope === 'collections' ? '已移除失效向量知识库' : '向量知识库已失效，已降级为按需检索'}
                    <button type="button" aria-label="清除失效提示" onClick={() => edit('staleCollectionIds', undefined)}><X size={13} /></button>
                  </span>}
                  {knowledgeOnly && <span className="capability-chip border-line bg-canvas text-control">仅使用知识库
                    <button type="button" aria-label="关闭仅使用知识库" onClick={() => edit('knowledgeOnly', false)}><X size={13} /></button>
                  </span>}
                  {deepSearch && !knowledgeOnly && <SearchChip key={conversationId} focus={searchFocus ?? 'general'} pendingStart={submission?.intent === 'research'}
                    change={value => edit('searchFocus', value)} close={() => edit('deepSearch', false)} />}
                  {browserMode && !knowledgeOnly && <span className="capability-chip border-line bg-canvas text-control">
                    网页取证：{browserMode === 'attach' ? '本机浏览器' : '无头浏览器'}
                    <button type="button" aria-label="关闭网页取证" onClick={() => edit('browserMode', undefined)}><X size={13} /></button>
                  </span>}
                  {!delegation && <span className="capability-chip border-line bg-canvas text-control">已关子Agent分工
                    <button type="button" aria-label="重新开启子Agent分工" onClick={() => edit('delegation', true)}><X size={13} /></button>
                  </span>}
                </> : undefined}
                notice={submission?.notice}
                onEdit={(draft) => {
                  if (editing) setQueueEdit({ ...editing, draft });
                  else setContent(draft);
                }}
                onCancelEdit={endQueueEdit}
                onSubmit={(steer) => void submit(steer)}
                controls={checkingArchive || submission?.readOnly ? undefined : {
                  conversationId,
                  snapshotEligible: Boolean(displayedTurns.length),
                  imageMenu:{supported:imageEditor.supported,count:draftImages.length,max:imageEditor.max,disabled:!imageEditor.canAdd||!!imageEditor.locked||imageEditor.busy,reason:imageEditor.addDisabledReason,pick:imageEditor.pick},
                  addons: composerAddonSlot?.menu?.map(({ activate, ...addon }) => ({
                    ...addon, activate: () => { activate(); messageInput.current?.focus(); },
                  })),
                  toolbarAddon: composerAddonSlot?.toolbar,
                  submitLabel: planQuestion ? '发送修改意见' : submission?.label,
                  onManageMaterials: () => void manageMaterials(),
                  composerReady: composerState.ready && !composerState.record?.deleted,
                  permission: chosenPermission,
                  model,
                  modelEnabled,
                  reasoning: chosenReasoning,
                  settingBusy: settingBusy || Boolean(conversationId && !currentSettings),
                  changeSetting: (field, value) => void changeSetting(field, value),
                  capabilities: capabilities.data,
                  mode,
                  setMode: (value) => edit('mode', value),
                  knowledgeOnly,
                  browserMode,
                  deepSearch, searchFocus,
                  toggleSearch: focus => composerSession.edit({ deepSearch: !deepSearch, searchFocus: focus }),
                  setBrowserMode: (value) => edit('browserMode', value),
                  setKnowledgeOnly: (value) => composerSession.edit({
                    knowledgeOnly: value, ...(value ? { browserMode: undefined } : {}),
                  }),
                  delegation,
                  setDelegation: (value) => edit('delegation', value),
                  materials: materials.data ?? [],
                  selected,
                  setSelected,
                  busy,
                  disabled: submitDisabled,
                  queueing: !planQuestion && !stoppedOptimistically && Boolean(active || queuedTurn || queue?.total),
                  editingQueued: Boolean(editing),
                  primary: !planQuestion && !editing && noInput ? running ? {
                    kind: 'stop', activate: () => void stop(running),
                  } : resumable ? {
                    kind: 'resume', activate: () => void resume(resumable), disabled: busy,
                  } : undefined : undefined,
                  steer: !planQuestion && !editing && !draftImages.length && running && currentDraft.trim() ? {
                    activate: () => void submit(true),
                    disabled: submitDisabled || Array.from(currentDraft.trim()).length > 20000,
                  } : undefined,
                  context: conversationId ? <ContextUsage key={conversationId} conversationId={conversationId}
                    active={false} version={domainRevision + ':' + contextRevision} onChanged={onContextChanged} /> : null,
                }}
              />
            </div>
          );
        })()}
        </>}
        </>}
      </div>
    </div>
  );
  const toggleCatalog = () => setEvidenceView({ ...currentEvidence, browsing: !currentEvidence.browsing });
  const evidence = (currentEvidence.visible || currentEvidence.tabs.length > 0) && <PreviewPane
    key={conversationId} visible={currentEvidence.visible} tabs={currentEvidence.tabs} active={shownEvidence} narrow={narrow}
    activate={(active) => setEvidenceView({ ...currentEvidence, active })} close={closeEvidence} renderDomain={previewSlot}
    openFile={openFile} collapse={collapseEvidence} toggleCatalog={toggleCatalog}
    companion={{
      refreshSignal: companionRefresh, onWorkspaceChanged, catalog: toggleCatalog,
      onOpenPreview: (href, label, trigger) => {
        const spec = companionPreview(href, label);
        if (spec) openPreview(spec, trigger);
      },
      escape: () => { if (narrow && currentEvidence.visible) collapseEvidence(); },
      onNavigateTop: to => void navigate(to),
      onRouteChanged: (id, path) => setEvidenceView(prev => {
        if (prev.conversation !== conversationId) return prev;
        const featured = workbenchCatalog?.featured;
        const bound = featured && new URL(featured.main.fullUrl, window.location.origin).pathname === new URL(path, window.location.origin).pathname;
        return { ...prev, tabs: prev.tabs.map(tab => tab.id === id
          ? { ...tab, fullUrl: path, contextHint: companionHint(path, featured),
              label: id === 'companion:research' ? (bound ? featured.main.label : '研发工作台') : tab.label } : tab) };
      }),
      onChatRoute: ({ conversationId: target, search, hash }) => {
        if (target !== conversationId) {
          void navigate('/chat/' + encodeURIComponent(target) + search + hash);
          return;
        }
        const incoming = new URLSearchParams(search);
        if (incoming.has('followup_node')) {
          const next = new URLSearchParams(searchParams);
          for (const key of ['followup_node', 'followup_intent', 'followup_revision']) {
            const value = incoming.get(key);
            if (value) next.set(key, value);
            else next.delete(key);
          }
          setSearchParams(next, { replace: true });
        }
        if (narrow) setEvidenceView(prev => ({ ...prev, visible: false }));
        requestFocus(target);
      },
    }}
    catalog={<MaterialCatalog key={conversationId} root={scrollArea} materials={materials.data ?? []} {...workbenchCatalog}
      openPreview={openPreview} count={currentEvidence.tabs.length} back={toggleCatalog} />} />;
  return <ChatFilePreview.Provider value={openFile}>
    <div className="workspace-split relative flex min-h-0 w-full flex-1 overflow-hidden">{transcript}{evidence}</div>
  </ChatFilePreview.Provider>;
}
