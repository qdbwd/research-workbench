import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { notifyConversationDirectory, useWorkspace } from '../../shared/state/workspace';
import { useKnowledgeChat } from '../knowledge/chatPlugin';
import { CodingLiveStrip } from '../research/CodingLiveStrip';
import { ExperimentLiveStrip } from '../research/ExperimentLiveStrip';
import { DownloadApproval } from '../sources/DownloadApproval';
import { useLearningChat } from '../learning/chatPlugin';
import { useResearchChat } from '../research/chatPlugin';
import { isExperimentEvent, isExperimentUpdate, publishExperiment } from '../research/experimentApi';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';
import { ChatShell, chatActivity } from './ChatShell';
import { useThreadStore } from './thread/threadStore';
import { useComposerDraft } from './useComposerDraft';
import { conversationPreferences } from './drafts/preferences';
import type { PreviewTabSpec } from './preview/spec';
import { renderDomainPreview } from './preview/DomainPreview';

export function ChatPage({ model, modelEnabled }: { model?: string; modelEnabled?: boolean } = {}) {
  const { conversationId } = useParams();
  const [params] = useSearchParams();
  const [request, setRequest] = useState<{ conversationId?: string; spec: PreviewTabSpec }>();
  const [researchEvent, setResearchEvent] = useState<{
    conversationId?: string; revision: number; experimentEvent?: Record<string, unknown>;
  }>();
  const thread = useThreadStore(conversationId, params.get('message'), (event) => {
    if (event.kind === 'research_state_changed' || isExperimentUpdate(event.kind)) {
      setResearchEvent({ conversationId, revision: event.sequence,
        experimentEvent: isExperimentUpdate(event.kind) && isExperimentEvent(event.data) ? event.data : undefined });
    }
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
    eventRevision: event?.revision,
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
  return <ChatShell conversationId={conversationId} thread={thread} composer={composer}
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
      {research.composerContextSlot}
    </div>}
    submission={research.submission} />;
}
