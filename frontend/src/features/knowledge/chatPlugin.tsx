import { useEffect, useState } from 'react';
import { ExternalLink, FileText } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import type { ChangeSet } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { returnLinkState } from '../../shared/ui/Workbench';
import { KnowledgeMount, MountedKnowledgeChips, type MountProps } from '../chat/KnowledgeMount';
import type { ComposerSession, ComposerState } from '../chat/drafts/session';
import { basePath as retrievalPath, type Collection } from '../tools/retrieval/types';

export function KnowledgeChangeSetCard({ draft, onPublished }: { draft: ChangeSet; onPublished: (id: string) => void }) {
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function publish() {
    if (busy || draft.requires_impact_confirmation) return;
    setBusy(true);
    setError('');
    try {
      await send('/api/changesets/' + encodeURIComponent(draft.id) + '/publish', { expected_revision: draft.revision });
      onPublished(draft.id);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return <section className="draft-link mt-1 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-[15px] py-3">
    <div className="flex min-w-[160px] flex-1 items-start gap-2.5">
      <FileText size={16} className="mt-0.5 shrink-0 text-brand" />
      <div className="min-w-0">
        <strong className="text-[13px] [overflow-wrap:anywhere]">{draft.operations[0]?.title || '知识维护草稿'}</strong>
        <p className="mt-0.5 mb-0 text-xs text-control">{draft.operations.length} 篇文章 · {draft.requires_impact_confirmation ? '须确认结构性影响' : '等待审阅'}</p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-1.5">
      <Link className="button button-secondary button-compact text-xs" state={returnLinkState(location, '返回对话')}
        to={'/knowledge/reviews/' + encodeURIComponent(draft.id)}>
        {draft.requires_impact_confirmation ? '前往审阅并确认影响' : '查看审阅页'} <ExternalLink size={12} />
      </Link>
      {!draft.requires_impact_confirmation && <Button type="button" compact disabled={busy} onClick={() => void publish()}>直接发布</Button>}
    </div>
    {error && <p role="alert" className="m-0 basis-full text-xs text-danger">{error}</p>}
  </section>;
}

export function useKnowledgeChat(
  conversationId: string | undefined, revision: string, version: number, isTrial: boolean,
  state: ComposerState, session: ComposerSession,
) {
  const [published, setPublished] = useState<Set<string>>(new Set());
  const [refresh, setRefresh] = useState(0);
  const groups = useResource<Collection[]>(isTrial ? null : retrievalPath + '/collections', version);
  const { collectionIds, ragScope, staleCollectionIds } = state.data;
  useEffect(() => {
    if (isTrial || !state.ready || state.record?.deleted || state.record?.pending || state.saving
      || groups.loading || groups.error || !Array.isArray(groups.data) || ragScope !== 'collections' || !collectionIds?.length) return;
    const available = new Set(groups.data.map((group) => group.id));
    const remaining = collectionIds.filter((id) => available.has(id));
    if (remaining.length === collectionIds.length) return;
    session.edit({ ragScope: remaining.length ? 'collections' : undefined, collectionIds: remaining.length ? remaining : undefined,
      staleCollectionIds: [...new Set([...(staleCollectionIds ?? []), ...collectionIds.filter((id) => !available.has(id))])] });
  }, [collectionIds, groups.data, groups.error, groups.loading, isTrial, ragScope, session,
    staleCollectionIds, state.ready, state.record, state.saving]);
  const drafts = useResource<{ items: ChangeSet[] }>(conversationId
    ? '/api/changesets/page?conversation_id=' + encodeURIComponent(conversationId) : null, revision + ':' + refresh);
  const mount: MountProps = {
    scope: state.data.ragScope ?? 'auto', ids: state.data.collectionIds ?? [], groups: groups.data ?? [],
    loading: groups.loading, error: groups.error, trial: isTrial,
    disabled: !state.ready || Boolean(state.record?.deleted || state.record?.pending),
    onChange: (scope, ids) => session.edit({
      ragScope: scope === 'auto' ? undefined : scope,
      collectionIds: scope === 'collections' ? ids : undefined,
      staleCollectionIds: undefined,
    }),
  };
  return {
    toolbar: <KnowledgeMount {...mount} />,
    beforeInput: mount.scope !== 'auto' && !isTrial ? <MountedKnowledgeChips {...mount} /> : null,
    footer: (runId: string) => drafts.data?.items?.filter((draft) =>
      draft.root_id === runId && !draft.content_removed && !published.has(draft.id)
      && ['draft', 'approved'].includes(draft.status)).map((draft) => (
      <KnowledgeChangeSetCard key={draft.id} draft={draft} onPublished={(id) => {
        setPublished((previous) => new Set(previous).add(id));
        setRefresh((value) => value + 1);
      }} />
    )),
  };
}
