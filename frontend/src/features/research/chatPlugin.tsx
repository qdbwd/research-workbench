import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FlaskConical, MessageSquare, X } from 'lucide-react';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import type { ChatSlots } from '../chat/ChatShell';
import type { ComposerAddon } from '../chat/ComposerControls';
import type { ComposerSession, ComposerState } from '../chat/drafts/session';
import type { FollowupAnchor } from '../chat/drafts/store';
import type { ThreadTurn } from '../chat/thread/threadStore';
import { ResearchDockLip } from './ResearchDockLip';
import { ResearchChatPane } from './ResearchChatPane';
import { ResearchReadOnlyBanner, researchContextHint } from './ResearchConversation';
import { isNewerResearchTask, researchApi, type ResearchTask } from './api';
import { nodeStatuses, type ResearchMap } from './mapApi';

export function useResearchChat({
  conversationId, archived, checkingArchive, domainRevision, eventRevision,
  composerState, composerSession, active,
}: {
  conversationId?: string;
  archived: boolean;
  checkingArchive: boolean;
  domainRevision: string;
  eventRevision?: number;
  composerState: ComposerState;
  composerSession: ComposerSession;
  active?: ThreadTurn;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [requestedTopic, requestTopic] = useState<{ id: string }>();
  const [researchRevision, setResearchRevision] = useState(0);
  const pending = composerState.record?.pending;
  const rejectedActivation = pending?.intent === 'research' && pending.state === 'rejected' ? pending.id : '';
  const research = useResource<ResearchTask | null>(
    conversationId ? `/api/conversations/${encodeURIComponent(conversationId)}/research-task` : null,
    domainRevision + ':' + eventRevision + ':' + researchRevision + ':' + rejectedActivation
      + ':' + (composerState.completed?.intent === 'research' ? composerState.completed.id : ''),
  );
  const [researchTab, setResearchTab] = useState<{ taskId: string; selected: boolean } | null>(null);
  const tabId = useId();
  const strip = useRef<HTMLButtonElement>(null);
  const conversationTab = useRef<HTMLButtonElement>(null);
  const openedResearchTab = useRef<HTMLButtonElement>(null);
  const [controlledResearch, setControlledResearch] = useState<ResearchTask | null>(null);
  const loadedResearch = conversationId && research.data &&
    (research.data.conversation_role || research.data.home_conversation_id === conversationId) ? research.data : null;
  const currentResearch = loadedResearch && controlledResearch?.id === loadedResearch.id
    && isNewerResearchTask(controlledResearch, loadedResearch) ? controlledResearch : loadedResearch;
  const researchTask = currentResearch;
  const readOnly = Boolean(
    researchTask && (
      researchTask.conversation_role === 'history'
      || researchTask.viewed_branch_archived
      || (!researchTask.conversation_role && researchTask.home_conversation_id !== conversationId)
    ),
  );
  const conversationBranchId = researchTask?.conversation_branch_id
    ?? researchTask?.viewed_branch_id
    ?? researchTask?.head.branch_id
    ?? researchTask?.write_branch_id
    ?? researchTask?.main_branch_id;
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
  const intent=searchParams.get('followup_intent');
  const experiment=intent==='experiment';
  const followupId = searchParams.get('followup_node');
  const followupRevision = searchParams.get('followup_revision');
  const followup = useResource<ResearchMap>(researchTask && followupId
    ? researchApi(researchTask.id) + '/map?' + new URLSearchParams(
      followupRevision
        ? { revision_id: followupRevision }
        : conversationBranchId
          ? { branch_id: conversationBranchId }
          : {},
    ).toString() : null,
  researchTask?.head.id);
  const followupNode = followupId ? followup.data?.nodes.find((node) => node.id === followupId) : null;
  const loadingFollowup = Boolean(followupId && (research.loading || followup.loading));
  const clearFollowup = useCallback(() => {
    setSearchParams((previous) => {
      if (previous.get('followup_intent')!==intent || previous.get('followup_node') !== followupId || previous.get('followup_revision') !== followupRevision) return previous;
      const next = new URLSearchParams(previous);
      next.delete('followup_node');
      next.delete('followup_intent');
      next.delete('followup_revision');
      return next;
    }, { replace: true });
  }, [followupId, followupRevision, intent, setSearchParams]);

  const researchBound = Boolean(researchTask && !['closed', 'completed'].includes(researchTask.status));
  useEffect(() => {
    if (!followupId || loadingFollowup || composerState.record?.pending) return;
    const missingTask = !researchTask && !research.error;
    if (missingTask || (followup.data && !followupNode)) clearFollowup();
  }, [followupId, loadingFollowup, composerState.record?.pending, researchTask, research.error, followup.data, followupNode, clearFollowup]);
  const { content, researchMode } = composerState.data;
  const startingResearch = Boolean(researchMode && !researchTask);
  const invalidGoal = Boolean(startingResearch && Array.from(content.trim()).length > 2000);
  useEffect(() => {
    if (!researchTask || !researchMode || !composerState.ready || composerState.saving
      || composerState.record?.pending || composerState.record?.deleted) return;
    composerSession.edit({ researchMode: undefined });
  }, [researchTask, researchMode, composerState.ready, composerState.saving,
    composerState.record?.pending, composerState.record?.deleted, composerSession]);
  const refreshResearch = useCallback(() => setResearchRevision((revision) => revision + 1), []);
  function researchChanged(next: ResearchTask) {
    setControlledResearch((previous) => previous?.id === next.id && isNewerResearchTask(previous, next) ? previous : next);
    refreshResearch();
  }
  const activeResearch = active?.input?.research;
  const workingElsewhere = researchTask && activeResearch?.task_id === researchTask.id
    && activeResearch.branch_id !== conversationBranchId;

  const topBannerSlot = researchTask && readOnly && conversationId && !archived
    ? <ResearchReadOnlyBanner key={conversationId} task={researchTask} conversationId={conversationId} onChanged={researchChanged} onRefresh={refreshResearch} />
    : researchTask && !readOnly && <ResearchDockLip ref={strip} key={researchTask.id} task={researchTask}
    isRunning={active?.status === 'running'}
    workingElsewhereBranch={workingElsewhere ? (activeResearch?.branch_name ?? '原分支') : null}
    onOpenPanel={() => selectResearchTab(true)} onOpenTopic={(id) => {
      requestTopic({ id });
      selectResearchTab(true);
    }} onChanged={researchChanged} />;

  const composerContextSlot = followupId && <div className="mb-2 flex min-w-0 items-center gap-2 rounded-[11px] border border-[#cde0d8] bg-[#eef5f2] px-3 py-1.5 text-xs text-brand">
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      {followupNode ? (experiment?'针对节点《'+followupNode.question+'》起草或推进独立实验':'追问地图议题：' + followupNode.question) : loadingFollowup ? '正在读取地图议题…' : '无法读取该地图议题'}
    </span>
    <Button type="button" variant="secondary" compact aria-label="移除地图追问锚点"
      disabled={Boolean(composerState.record?.pending)} onClick={clearFollowup}><X size={13} /></Button>
  </div>;

  const menu: ComposerAddon[] = [];
  if (researchTask) menu.push({ label: '查看研发简报', description: '展开本会话研发面板', icon: FlaskConical,
    activate: () => selectResearchTab(true) });
  else if (!researchMode) menu.push({ label: '研发模式', description: '以研究目标启动深度调研与地图验证', icon: FlaskConical,
    disabled: research.loading || !composerState.ready || Boolean(composerState.record?.pending),
    activate: () => composerSession.edit({ researchMode: true }) });
  const researchChip = researchMode && !researchTask ? <Button type="button" variant="secondary" compact
    className="shrink-0 !rounded-full !bg-[#eef5f2] !text-brand"
    aria-label="关闭研发模式" onClick={() => composerSession.edit({ researchMode: undefined })}>
    <span>研发模式</span> <X size={13} aria-hidden="true" />
  </Button> : null;

  const workspaceViewSlot: ChatSlots['workspaceViewSlot'] = ({ transcript, drawerToggle, evidence, narrowEvidence }) => (
    <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
    {hasResearchTab && <div className="workspace-tabs flex shrink-0 items-center gap-1 border-b border-line bg-white px-3 py-1.5" inert={narrowEvidence}>
    <div className="flex gap-1" role="tablist" aria-label="工作区标签页"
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
    </div>
    {showResearch && drawerToggle}
    </div>}
      <div className="workspace-split relative flex min-h-0 w-full flex-1 overflow-hidden">
        <div className={`min-h-0 min-w-0 flex-1 flex-col ${showResearch ? 'hidden' : 'flex'}`}
          role={hasResearchTab ? 'tabpanel' : undefined} id={`${tabId}-chat-panel`}
          aria-labelledby={hasResearchTab ? `${tabId}-chat` : undefined} inert={Boolean(showResearch)}>
          {transcript(Boolean(showResearch))}
        </div>
    {hasResearchTab && researchTask && <div role="tabpanel" id={`${tabId}-research-panel`} aria-labelledby={`${tabId}-research`}
      className={`scrollbar-subtle min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain ${showResearch ? '' : 'hidden'}`}
      inert={!showResearch || (narrowEvidence)}>
      <ResearchChatPane
        key={researchTask.id}
        task={researchTask}
        conversationId={conversationId}
        activeRun={active}
        onRunChanged={refreshResearch}
        onOpenChat={() => selectResearchTab(false)}
        requestedTopic={requestedTopic}
      />
    </div>}
        {evidence}
      </div>
    </div>
  );
  const context = followupNode ? [
    experiment?'【针对节点《'+followupNode.question+'》起草或推进独立实验】请补齐五项实验设计，区分公开输入与仅裁判可见的留出真值，提交评测裁判草稿供我审阅。':'【追问地图议题】', '节点 ID：' + followupNode.id, '主题：' + followupNode.question,
    '状态：' + (nodeStatuses[followupNode.status] ?? followupNode.status),
    '结论：' + (followupNode.conclusion || '尚无结论'),
  ].join('\n') : undefined;

  return {
    snapshotBranch: researchTask?.conversation_branch_id ? {
      taskId: researchTask.id, branchId: researchTask.conversation_branch_id,
      branchName: researchTask.conversation_branch_name ?? researchTask.viewed_branch_name ?? '当前分支',
    } : undefined,
    topBannerSlot, composerContextSlot, workspaceViewSlot, menu, researchChip,
    submission: {
      intent: startingResearch ? 'research' as const : undefined,
      label: startingResearch ? '开始研发' : undefined,
      placeholder: readOnly ? '此研发会话为只读' : startingResearch ? '写下研发目标、范围或要验证的问题…' : undefined,
      readOnly,
      emptyState: researchTask && !readOnly ? researchContextHint : undefined,
      blocked: loadingFollowup || invalidGoal || Boolean(startingResearch && researchBound),
      notice: invalidGoal ? <p role="alert" className="my-1 text-xs text-danger">研发目标最多 2000 字，当前输入已保留。</p> : undefined,
      context,
      followup: followupNode ? { nodeId: followupNode.id, revisionId: followupRevision } : undefined,
      onFollowupAccepted: (anchor: FollowupAnchor) => {
        if (anchor.nodeId === followupId && anchor.revisionId === followupRevision) clearFollowup();
      },
    },
  };
}
