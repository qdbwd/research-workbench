import { Select } from '../../shared/ui/Select';
import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { StatusPill } from '../../shared/ui/StatusPill';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { BackLink } from '../../shared/ui/Workbench';
import { messageOf, send, statusText, usePagedResource, useResource } from '../../shared/api/api';
import {
  ChangeReview,
  Empty,
  ErrorBox,
  Loading,
  PageTitle,
} from '../../shared/ui/components';
import type { ChangeSet } from '../../shared/types/types';
import { useWorkspace } from '../../shared/state/workspace';
import { KnowledgeTabs } from '../knowledge/KnowledgeTabs';

export function ChangesPage() {
  const { version } = useWorkspace();
  const [status, setStatus] = useState('pending');
  const guide = useFeatureGuide('审阅说明',
    '助手整理或修改知识库正文时会先生成草稿。你可以核对变更、编辑内容，确认发布后才会写入正式知识库。');
  const result = usePagedResource<ChangeSet>(`/api/changesets/page?status=${status}`, version);
  return (
    <>
      <PageTitle title="知识库">
        <Link className="button secondary button-secondary" to="/runs">
          查看运行记录 →
        </Link>
      </PageTitle>
      <KnowledgeTabs />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="m-0 text-[15px] font-semibold">知识变更审阅</h2>
        {guide.trigger}
      </div>
      {guide.panel}
      <label className="mb-5 max-w-xs">
        审阅状态
        <Select value={status} onValueChange={(nextValue) => setStatus(nextValue)}>
          <Select.Option value="pending">待审草稿</Select.Option>
          <Select.Option value="published">已发布变更</Select.Option>
          <Select.Option value="rejected">已拒绝</Select.Option>
          <Select.Option value="">全部记录</Select.Option>
        </Select>
      </label>
      <ErrorBox message={result.error} />
      {result.loading && !result.data.length ? (
        <Loading />
      ) : result.data?.length ? (
        <div className="grid gap-2.5">
          {result.data.map((draft) => {
            const pending = draft.status === 'draft' || draft.status === 'pending';
            return (
              <article className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-white p-4 transition-colors hover:border-[#cde0d8]" key={draft.id}>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="m-0 text-sm font-semibold [overflow-wrap:anywhere]">
                      {draft.content_removed ? '已删除文章的发布回执' : draft.operations[0]?.title || '知识维护变更'}
                    </h3>
                    <StatusPill tone={pending ? 'warning' : draft.status === 'published' ? 'success' :
                      draft.status === 'rejected' ? 'danger' : 'neutral'}>
                      {pending ? '待审草稿' : statusText[draft.status] ?? draft.status}
                    </StatusPill>
                  </div>
                  <p className="m-0 mt-1 text-xs text-muted">
                    {draft.content_removed ? '正文已清理' : draft.operations.length + ' 篇文章'} · 修订 {draft.revision}
                    {draft.proactive ? ' · 主动建议' : ''}
                  </p>
                </div>
                <Link className="button button-secondary button-compact shrink-0" to={`/knowledge/reviews/${draft.id}`}>
                  {pending ? '审阅草稿 ↗' : '查看记录 ↗'}
                </Link>
              </article>
            );
          })}
        </div>
      ) : (
        <Empty title="暂无知识变更">Agent 准备的草稿和你保存的编辑会显示在这里。</Empty>
      )}
      {result.next && (
        <Button
          variant="secondary"
          className="mt-4"
          disabled={result.loading}
          onClick={result.loadMore}
        >
          {result.loading ? '正在加载…' : '加载更多变更'}
        </Button>
      )}
    </>
  );
}

export function ChangePage() {
  const { changesetId } = useParams();
  const { version, refresh } = useWorkspace();
  const result = useResource<ChangeSet>(`/api/changesets/${changesetId}`, version);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function action(path: string, body: unknown, method = 'POST') {
    setBusy(true);
    setError('');
    try {
      await send(path, body, method);
      refresh();
    } catch (error) {
      setError(messageOf(error));
      throw error;
    } finally {
      setBusy(false);
    }
  }
  const draft = result.data;
  return (
    <>
      <BackLink to="/knowledge/reviews">返回知识库审阅</BackLink>
      <PageTitle title="审阅知识变更" />
      <ErrorBox message={error || result.error} />
      {draft?.retention_intent === 'temporary' && draft.status !== 'published' && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-white p-4">
          <span className="text-sm text-muted">
            这份草稿属于原会话。独立保留后，删除会话也会保留草稿。
          </span>
          <Button
            className="secondary button-secondary"
            disabled={busy}
            onClick={() => {
              void action(`/api/changesets/${draft.id}/save`, {
                expected_revision: draft.revision,
              }).catch(() => {});
            }}
          >
            独立保留草稿
          </Button>
        </div>
      )}
      {draft?.content_removed && (
        <p className="rounded-lg border border-line p-4 text-sm text-muted">
          对应文章已删除，无引用的审阅正文已清理。仅保留发布身份，防止旧请求重复发布。
        </p>
      )}
      {draft?.retention_intent === 'saved' && !draft.content_removed && (
        <p className="text-sm text-muted">已独立保留，可在知识库的“草稿与审阅”中继续查看。</p>
      )}
      {result.error ? null : result.loading ? (
        <Loading />
      ) : (
        draft &&
        !draft.content_removed && (
          <ChangeReview
            key={`${draft.id}:${draft.revision}`}
            draft={draft}
            busy={busy}
            onPublish={async (confirm) => {
              await action(`/api/changesets/${draft.id}/publish`, {
                expected_revision: draft.revision,
                confirm_impact: confirm,
              }).catch(() => {});
            }}
            onReject={async () => {
              await action(`/api/changesets/${draft.id}/reject`, {
                expected_revision: draft.revision,
              }).catch(() => {});
            }}
            onEdit={async (operations) => {
              await action(
                `/api/changesets/${draft.id}`,
                { expected_revision: draft.revision, operations },
                'PUT',
              );
            }}
          />
        )
      )}
    </>
  );
}
