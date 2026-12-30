import { usePilot } from './autopilotApi';
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FlaskConical, X } from 'lucide-react';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { companionTab, type PreviewTabSpec, type WorkbenchFeatured } from '../chat/preview/spec';
import type { ComposerAddon } from '../chat/ComposerControls';
import type { ComposerSession, ComposerState } from '../chat/drafts/session';
import type { FollowupAnchor } from '../chat/drafts/store';
import type { ThreadTurn } from '../chat/thread/threadStore';
import { ResearchDockLip } from './ResearchDockLip';
import { ResearchReadOnlyBanner, researchContextHint } from './ResearchConversation';
import { isNewerResearchTask, researchApi, researchPath, researchStatuses, type ResearchTask } from './api';
import { nodeStatuses, type ResearchMap } from './mapApi';

export function useResearchChat({
  conversationId, archived, checkingArchive, domainRevision, eventRevision,
  composerState, composerSession, active, openCompanion, planPending,
}: {
  conversationId?: string;
  archived: boolean;
  checkingArchive: boolean;
  domainRevision: string;
  eventRevision?: number;
  composerState: ComposerState;
  composerSession: ComposerSession;
  active?: ThreadTurn;
  planPending?: boolean;
  openCompanion?: (spec: PreviewTabSpec) => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [researchRevision, setResearchRevision] = useState(0);
  const pending = composerState.record?.pending;
  const rejectedActivation = pending?.intent === 'research' && pending.state === 'rejected' ? pending.id : '';
  const research = useResource<ResearchTask | null>(
    conversationId ? `/api/conversations/${encodeURIComponent(conversationId)}/research-task` : null,
    domainRevision + ':' + eventRevision + ':' + researchRevision + ':' + rejectedActivation
      + ':' + (composerState.completed?.intent === 'research' ? composerState.completed.id : ''),
  );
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
  const pilot=usePilot(researchTask?.id,conversationBranchId,[domainRevision,eventRevision,researchRevision].join(':'));
  const branchName = researchTask?.conversation_branch_name ?? researchTask?.viewed_branch_name ?? researchTask?.write_branch_name ?? 'main';
  const routes = { map: '研究地图', brief: '简报与方法', experiments: '独立实验', deliveries: '研发成果' };
  function shortcut(task: ResearchTask, tab: keyof typeof routes, node?: string) {
    const query = new URLSearchParams({ tab });
    if (conversationBranchId) query.set('branch', conversationBranchId);
    if (node) query.set('node', node);
    return companionTab('research', researchPath(task.id) + '?' + query,
      '研发工作台 · ' + task.title, routes[tab] + ' · 分支 ' + branchName);
  }
  const count = researchTask?.workbench?.counts?.map_nodes;
  const workbenchShortcut: WorkbenchFeatured | undefined = researchTask && !archived && !checkingArchive ? {
    title: researchTask.title, branch: branchName,
    description: researchStatuses[researchTask.status] + ' · 研究地图 V' + researchTask.head.number
      + (count == null ? '' : '（' + count + ' 节点）'),
    main: shortcut(researchTask, 'map'),
    actions: (Object.keys(routes) as (keyof typeof routes)[]).map(tab => ({
      label: routes[tab], spec: shortcut(researchTask, tab),
    })),
  } : undefined;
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
    : researchTask && !readOnly && <ResearchDockLip key={researchTask.id+':'+conversationBranchId} task={researchTask} pilot={pilot.data} planPending={planPending} refresh={refreshResearch}
    isRunning={active?.status === 'running'}
    workingElsewhereBranch={workingElsewhere ? (activeResearch?.branch_name ?? '原分支') : null}
    onOpenWorkbench={tab => openCompanion?.(shortcut(researchTask, tab))}
    onOpenTopic={id => openCompanion?.(shortcut(researchTask, 'map', id))} onChanged={researchChanged} />;

  const composerContextSlot = followupId && <div className="mb-2 flex min-w-0 items-center gap-2 rounded-[11px] border border-[#cde0d8] bg-[#eef5f2] px-3 py-1.5 text-xs text-brand">
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      {followupNode ? (experiment?'针对节点《'+followupNode.question+'》起草或推进独立实验':'追问地图议题：' + followupNode.question) : loadingFollowup ? '正在读取地图议题…' : '无法读取该地图议题'}
    </span>
    <Button type="button" variant="secondary" compact aria-label="移除地图追问锚点"
      disabled={Boolean(composerState.record?.pending)} onClick={clearFollowup}><X size={13} /></Button>
  </div>;

  const menu: ComposerAddon[] = [];
  if (researchTask) menu.push({ label: '在右侧查看研发工作台', description: '打开当前任务简报、研究地图与独立实验', icon: FlaskConical,
    activate: () => openCompanion?.(shortcut(researchTask, 'brief')) });
  else if (!researchMode) menu.push({ label: '研发模式', description: '以研究目标启动深度调研与地图验证', icon: FlaskConical,
    disabled: research.loading || !composerState.ready || Boolean(composerState.record?.pending),
    activate: () => composerSession.edit({ researchMode: true }) });
  const researchChip = researchMode && !researchTask ? <><Button type="button" variant="secondary" compact
    className="shrink-0 !rounded-full !bg-[#eef5f2] !text-brand"
    aria-label="关闭研发模式" onClick={() => composerSession.edit({ researchMode: undefined, researchPlanMode: undefined })}>
    <span>研发模式</span> <X size={13} aria-hidden="true" />
  </Button><div role="group" aria-label="研发计划模式" className="inline-flex min-w-0 flex-wrap gap-0.5 rounded-xl border border-line bg-canvas p-0.5">
    {(['plan','skip'] as const).map((m)=><button key={m} type="button" aria-pressed={(composerState.data.researchPlanMode??'plan')===m} disabled={!!pending}
      className="min-h-[34px] rounded-lg px-2 text-xs text-control aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:text-brand"
      onClick={()=>composerSession.edit({researchPlanMode:m})}>{m==='plan'?'先对齐计划（默认）':'跳过计划直进'}</button>)}</div></> : null;

  const context = followupNode ? [
    experiment?'【针对节点《'+followupNode.question+'》起草或推进独立实验】请补齐五项实验设计，区分公开输入与仅裁判可见的留出真值，提交评测裁判草稿供我审阅。':'【追问地图议题】', '节点 ID：' + followupNode.id, '主题：' + followupNode.question,
    '状态：' + (nodeStatuses[followupNode.status] ?? followupNode.status),
    '结论：' + (followupNode.conclusion || '尚无结论'),
  ].join('\n') : undefined;

  return {
    pilot, liveTask:researchTask, liveBranch:conversationBranchId, liveReadonly:readOnly||archived||checkingArchive,
    snapshotBranch: researchTask?.conversation_branch_id ? {
      taskId: researchTask.id, branchId: researchTask.conversation_branch_id,
      branchName: researchTask.conversation_branch_name ?? researchTask.viewed_branch_name ?? '当前分支',
    } : undefined,
    topBannerSlot, composerContextSlot, workbenchShortcut, refreshResearch, researchRevision, menu, researchChip,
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
