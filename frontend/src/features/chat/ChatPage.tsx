import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { notifyConversationDirectory, useWorkspace } from '../../shared/state/workspace';
import { useKnowledgeChat } from '../knowledge/chatPlugin';
import { CodingLiveStrip } from '../research/CodingLiveStrip';
import { ExperimentLiveStrip } from '../research/ExperimentLiveStrip';
import { DownloadApproval } from '../sources/DownloadApproval';
import { useLearningChat } from '../learning/chatPlugin';
import { AutopilotNotice, AutopilotResumeBar, AutopilotSummaryCard } from '../research/AutopilotLiveStrip';
import { ResearchPlanApproveBar, ResearchPlanInlineCard } from '../research/ResearchPlanProposal';
import { isAutopilotEvent, isAutopilotUpdate, pausedStatus, publishAutopilot, useScopedCommand } from '../research/autopilotApi';
import { useResearchChat } from '../research/chatPlugin';
import { isExperimentEvent, isExperimentUpdate, publishExperiment } from '../research/experimentApi';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';
import { ChatShell, chatActivity } from './ChatShell';
import { api } from '../../shared/api/api';
import { useThreadStore, type ThreadItem, type ThreadSnapshot } from './thread/threadStore';
import { useComposerDraft } from './useComposerDraft';
import { conversationPreferences } from './drafts/preferences';
import { researchPath } from '../research/api';
import { companionTab, type PreviewTabSpec } from './preview/spec';
import { renderDomainPreview } from './preview/DomainPreview';

export function ChatPage({ model, modelEnabled }: { model?: string; modelEnabled?: boolean } = {}) {
  const { conversationId } = useParams();
  const [params] = useSearchParams();
  const [request, setRequest] = useState<{ conversationId?: string; spec: PreviewTabSpec }>();
  const [researchEvent, setResearchEvent] = useState<{
    conversationId?: string; revision: number; experimentEvent?: Record<string, unknown>;
  }>();
  const thread = useThreadStore(conversationId, params.get('message'), (event) => {
    if (event.kind === 'research_state_changed' || isExperimentUpdate(event.kind) || isAutopilotUpdate(event.kind)) {
      setResearchEvent({ conversationId, revision: event.sequence,
        experimentEvent: isExperimentUpdate(event.kind) && isExperimentEvent(event.data) ? event.data : undefined });
    }
    if(isAutopilotUpdate(event.kind) && isAutopilotEvent(event.data)) publishAutopilot(event.data);
    if (isExperimentUpdate(event.kind) && isExperimentEvent(event.data)) publishExperiment(event.data);
  });
  const { domainRevision, active } = chatActivity(thread.snapshot);
  const downloadRevision = thread.snapshot?.turns.flatMap(turn =>
    turn.items.filter(item => item.name === 'request_external_download').map(item => item.id + ':' + item.status),
  ).join(',');
  const { version, refresh } = useWorkspace();
  const event = researchEvent?.conversationId === conversationId ? researchEvent : undefined;
  const projectId = params.get('project');
  const composer = useComposerDraft(conversationId, params.get('draft') ?? undefined,
    !conversationId && projectId && /^[0-9a-f-]{36}$/.test(projectId) ? projectId : undefined);
  const { record, ready, saving } = composer.state;
  useEffect(() => {
    const current = thread.snapshot;
    if (!current || !ready || saving || !record || record.revision || record.pending || record.deleted) return;
    composer.session.hydratePreferences(conversationPreferences(current));
  }, [thread.snapshot, ready, saving, record, composer.session]);
  const research = useResearchChat({
    conversationId, archived: Boolean(thread.snapshot?.conversation.archived_at),
    checkingArchive: Boolean(conversationId && !thread.snapshot?.conversation), domainRevision, active,
    planPending:thread.snapshot?.active_question?.kind==='research_plan', eventRevision: event?.revision,
    openCompanion: spec => setRequest({ conversationId, spec }),
    composerState: composer.state, composerSession: composer.session,
  });
  const learning = useLearningChat(conversationId, domainRevision, composer.state, composer.session);
  const knowledge = useKnowledgeChat(conversationId, domainRevision, version, composer.state, composer.session);
  const topBanner = research.topBannerSlot
    ? <div className="flex w-full min-w-0 flex-col gap-1.5">
        {research.topBannerSlot}
        {learning.topBannerSlot && <div className="border-t border-line pt-1.5">{learning.topBannerSlot}</div>}
      </div>
    : learning.topBannerSlot;
  const question = thread.snapshot?.active_question?.kind==='research_plan' ? thread.snapshot.active_question : null;
  const conflictRead = useRef<AbortController | null>(null);
  useEffect(() => () => conflictRead.current?.abort(), [conversationId, question?.id, question?.revision]);
  const sameQuestion = (s: ThreadSnapshot) => !!question && s.active_question?.id === question.id && s.active_question.revision === question.revision;
  function refreshPlan() {
    research.refreshResearch();
    if (!conversationId || !question) return;
    conflictRead.current?.abort();
    const controller = new AbortController();
    conflictRead.current = controller;
    void api<ThreadSnapshot>('/api/conversations/' + encodeURIComponent(conversationId) + '/snapshot', { signal: controller.signal })
      .then(latest => { if (!controller.signal.aborted) thread.patch(s => sameQuestion(s) ? { ...s, active_question: latest.active_question } : s); })
      .catch(() => { /* 保留原提案与文字；下次重试或现有事件流仍可刷新。 */ });
  }
  const live=research.liveTask&&research.liveBranch&&research.pilot.data?{task:research.liveTask,branch:research.liveBranch,view:research.pilot.data,
    readOnly:research.liveReadonly||research.liveTask.status!=='open',refresh:research.refreshResearch,open:(spec:PreviewTabSpec)=>setRequest({conversationId,spec})}:null;
  const scope=[conversationId,live?.task.id,live?.branch,live?.view.active_session?.id].join(':');
  const pauseScope = scope + ':' + (live?.view.active_session?.segment_index ?? 0);
  const paused = live && pausedStatus(live.view.active_session?.status);
  // 两处入口共用在途锁和重试身份，离开本段停顿时取消旧请求。
  const pauseCommand = useScopedCommand(paused ? pauseScope : '');
  const { liveTask, liveBranch } = research;
  const openPlan = liveTask?.status === 'open' && liveBranch && !research.liveReadonly
    ? () => setRequest({ conversationId, spec: companionTab('research',
        researchPath(liveTask.id) + '?' + new URLSearchParams({ tab: 'brief', branch: liveBranch, doc: 'plan_md' }),
        '研发工作台 · ' + liveTask.title) })
    : undefined;
  return <ChatShell onOpenPlanDoc={openPlan} conversationId={conversationId} thread={thread} composer={composer}
    model={model} modelEnabled={modelEnabled}
    topBannerSlot={topBanner}
    composerAddonSlot={{
      menu: [learning.menu, ...research.menu],
      beforeInput: knowledge.beforeInput || research.researchChip ? <>{knowledge.beforeInput}{research.researchChip}</> : null,
      toolbar: knowledge.toolbar,
    }}
    companionRequest={request?.conversationId === conversationId ? request : undefined}
    companionRefresh={{ version: [domainRevision, version, event?.revision, research.researchRevision].join(':'),
      experimentEvent: event?.experimentEvent }}
    onWorkspaceChanged={directory => {
      refresh();
      research.refreshResearch();
      if (directory) notifyConversationDirectory(directory);
    }}
    workbenchCatalog={{ featured: research.workbenchShortcut, spaces: [
      { space: 'research', path: '/research', label: '研发工作台',
        description: research.workbenchShortcut ? '浏览或切换全部研发专题' : '查阅全部研发专题与研究地图' },
      { space: 'knowledge', path: '/knowledge', label: '知识库', description: '查阅知识文章、审阅草稿与检索' },
      { space: 'sources', path: '/sources', label: '材料与来源', description: '阅读原文、上传材料、管理数据与模型' },
    ] }}
    previewSlot={renderDomainPreview}
    turnFooterSlot={(turn, openPreview) => <>
      {turn.output_counts && <RunOutputSummaryCard runId={turn.id} branch={research.snapshotBranch} counts={turn.output_counts} showDetails={false} onOpenPreview={openPreview} />}
      {knowledge.footer(turn.id)}
    </>}
    composerContextSlot={<div className="grid max-h-[36dvh] min-w-0 gap-1.5 overflow-auto mb-1.5 empty:mb-0">
      {conversationId && <DownloadApproval key={conversationId} conversationId={conversationId}
        revision={domainRevision + ':' + downloadRevision} />}
      {research.liveTask&&research.liveBranch&&<CodingLiveStrip onRefreshTask={research.refreshResearch} key={[conversationId,research.liveTask.id,research.liveBranch].join(':')}
        task={research.liveTask} branch={research.liveBranch} readonly={research.liveReadonly}
        openCompanion={spec=>setRequest({conversationId,spec})}/>}
      {research.liveTask&&research.liveBranch&&<ExperimentLiveStrip key={conversationId+':'+research.liveBranch} task={research.liveTask} branch={research.liveBranch} readonly={research.liveReadonly}
        revision={[domainRevision,event?.revision,version,research.researchRevision].join(':')} openCompanion={spec=>setRequest({conversationId,spec})}/>}
      {live&&<AutopilotNotice key={scope} {...live}/>}
      {research.composerContextSlot}
      {research.pilot.error&&<p className="m-0 text-xs text-control">无法读取推进状态。 <button type="button" onClick={research.pilot.refresh}>重试</button></p>}
    </div>}
    planSlots={question ? {card:<ResearchPlanInlineCard key={question.id+':'+question.revision} question={question}/>,
      bar:<ResearchPlanApproveBar key={question.id+':'+question.revision} question={question} view={research.pilot.data} readOnly={research.liveReadonly || research.liveTask?.status !== 'open'}
        refresh={refreshPlan} accepted={answered => {
          // HTTP 先到时一次发布；若事件已先写入，则保留服务端时间与原顺序。
          thread.patch(s => {
            if (!sameQuestion(s)) return s;
            const item: ThreadItem = {
              id: 'plan:' + question.id, kind: 'plan_proposal', status: 'completed',
              question_id: question.id, request: question.request, answer: answered.answer,
            };
            return { ...s, active_question: null, turns: s.turns.map(turn => {
              if (turn.id !== (question.root_id ?? question.run_id)) return turn;
              const prior = turn.items.find(i => i.id === item.id);
              const items = prior ? turn.items.map(i => i === prior ? { ...item, ...i } : i) : [...turn.items, item];
              return { ...turn, items };
            }) };
          });
          research.refreshResearch();
        }}/>}:undefined}
    autopilotSlots={paused ? {
      card: <AutopilotSummaryCard key={pauseScope} {...live} cmd={pauseCommand} />,
      bar: <AutopilotResumeBar key={pauseScope} {...live} cmd={pauseCommand} />,
    } : undefined}
    submission={research.submission} />;
}
