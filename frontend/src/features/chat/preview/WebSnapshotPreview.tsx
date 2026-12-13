import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, messageOf, useResource } from '../../../shared/api/api';
import { useWorkspace } from '../../../shared/state/workspace';
import { Button } from '../../../shared/ui/Button';
import { ErrorBox, Loading, Markdown } from '../../../shared/ui/components';
import { Original, type SnapshotMeta, useRetain } from '../WebSnapshotsSection';

type Page = SnapshotMeta & {
  content: string;
  start: number;
  end: number;
  total_chars: number;
  has_more: boolean;
  next_start: number | null;
};
export function WebSnapshotPreview({ endpoint }: { endpoint: string }) {
  const { version } = useWorkspace();
  const [attempt, setAttempt] = useState(0);
  const reload = () => setAttempt((value) => value + 1);
  const { data, error, apiError } = useResource<Page>(
    endpoint + '?start=0&length=6000',
    `${version}:${attempt}`,
  );
  const [extra, append] = useState<Page[]>([]);
  const [failure, setFailure] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const save = useRetain();
  useEffect(() => () => pending.current?.abort(), []);
  const issue = apiError ?? failure;
  if (issue instanceof ApiError && issue.status === 410 && issue.code === 'web_snapshot_expired') {
    const meta = issue.meta ?? {};
    return (
      <section className="grid justify-items-start gap-3 rounded-xl border border-[#eed7ab] bg-[#fef8ec] p-4 text-[13px] text-control">
        <strong className="text-[#8a5a18]">24 小时临时网页快照已过期清理</strong>
        <strong>{String(meta.title ?? '参考网页')}</strong>
        <span>
          来源域名：{String(meta.domain ?? '')} · 清理时间：
          {meta.expired_at ? new Date(String(meta.expired_at)).toLocaleString('zh-CN') : '时间未知'}
        </span>
        为避免污染材料库，未保留的临时网页快照默认在 24
        小时后自动清理正文，你仍可直接访问原始网页链接。
        <Original url={String(meta.url ?? '')} label="打开原网页 ↗" />
      </section>
    );
  }
  if (error)
    return (
      <div className="grid justify-items-start gap-2">
        <ErrorBox message={error} />
        <Button compact variant="secondary" onClick={reload}>
          重试
        </Button>
      </div>
    );
  if (!data) return <Loading />;
  const last = extra.at(-1) ?? data;
  async function more() {
    if (last.next_start === null || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setFailure(undefined);
    try {
      const page = await api<Page>(endpoint + '?start=' + last.next_start + '&length=6000', {
        signal: controller.signal,
      });
      if (!controller.signal.aborted) append((pages) => [...pages, page]);
    } catch (e) {
      if (!controller.signal.aborted) setFailure(e);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  const saved = save.receipt?.retained[0] ?? save.receipt?.already_retained[0];
  const source = data.promoted_source_id ?? saved?.source_id;
  return (
    <div className="grid gap-3 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-brand">
          {source
            ? '已入材料库'
            : '将于 ' + new Date(data.expires_at).toLocaleString('zh-CN') + ' 清理'}
        </span>
        <Original url={data.url} />
        {source ? (
          <Link
            className="button button-secondary button-compact"
            to={'/sources/' + encodeURIComponent(source)}
          >
            查看材料
          </Link>
        ) : (
          <Button
            compact
            disabled={!data.can_retain || save.busy}
            onClick={() => save.retain([data.id], [])}
          >
            保留到材料库
          </Button>
        )}
        {!source && !data.can_retain && '当前会话不允许保留网页'}
      </div>
      <ErrorBox message={save.error || save.receipt?.failed[0]?.detail || ''} />
      <strong className="text-base text-ink">{data.title}</strong>
      <span>
        {data.url} · 共 {data.total_chars.toLocaleString()} 字
      </span>
      <div className="min-w-0 text-sm leading-[1.9] text-ink [overflow-wrap:anywhere] [&_.markdown]:text-sm [&_.markdown]:leading-[1.9]">
        <Markdown text={data.content + extra.map((page) => page.content).join('')} />
      </div>
      <ErrorBox message={failure ? messageOf(failure) : ''} />
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <span>
          已显示 {last.end.toLocaleString()} / {data.total_chars.toLocaleString()} 字
        </span>
        {last.has_more ? (
          <Button compact variant="secondary" disabled={loading} onClick={more}>
            加载更多（下一段 6,000 字）
          </Button>
        ) : (
          <span>已显示全部正文</span>
        )}
      </div>
    </div>
  );
}
