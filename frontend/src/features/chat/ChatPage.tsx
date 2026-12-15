import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useWorkspace } from '../../shared/state/workspace';
import { useKnowledgeChat } from '../knowledge/chatPlugin';
import { useLearningChat } from '../learning/chatPlugin';
import { useResearchChat } from '../research/chatPlugin';
import { isExperimentEvent, publishExperiment } from '../research/experimentApi';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';
import { ChatShell, chatActivity } from './ChatShell';
import { useThreadStore } from './thread/threadStore';
import { useComposerDraft } from './useComposerDraft';
import { conversationPreferences } from './drafts/preferences';
import { renderDomainPreview } from './preview/DomainPreview';

export function ChatPage({ model, modelEnabled }: { model?: string; modelEnabled?: boolean } = {}) {
  const { conversationId } = useParams();
  const [params] = useSearchParams();
  const [researchEvent, setResearchEvent] = useState<{ conversationId?: string; revision: number }>();
  const thread = useThreadStore(conversationId, params.get('message'), (event) => {
    if (event.kind === 'research_state_changed' || event.kind === 'research_experiment_updated') {
      setResearchEvent({ conversationId, revision: event.sequence });
    }
    if (event.kind === 'research_experiment_updated' && isExperimentEvent(event.data)) publishExperiment(event.data);
  });
  const { domainRevision, active } = chatActivity(thread.snapshot);
  const { version } = useWorkspace();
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
    eventRevision: researchEvent?.conversationId === conversationId ? researchEvent?.revision : undefined,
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
    workspaceViewSlot={research.workspaceViewSlot}
    previewSlot={renderDomainPreview}
    turnFooterSlot={(turn, openPreview) => <>
      {turn.output_counts && <RunOutputSummaryCard runId={turn.id} branch={research.snapshotBranch} counts={turn.output_counts} showDetails={false} onOpenPreview={openPreview} />}
      {knowledge.footer(turn.id)}
    </>}
    composerContextSlot={research.composerContextSlot}
    submission={research.submission} />;
}
