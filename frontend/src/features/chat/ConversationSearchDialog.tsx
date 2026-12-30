import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import { Search } from 'lucide-react';
import { messageOf, usePagedResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { stripMarkdownSummary } from '../../shared/ui/stripMarkdownSummary';
import { Button } from '../../shared/ui/Button';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { patchConversation } from './conversationApi';
import type { Conversation } from '../../shared/types/types';

type ConversationResult = Conversation & {
  activity_at: string | null;
  excerpt: string;
  match_message_id: string | null;
};

// 首条消息可能被截作标题。仅清理明显的 Markdown 标题或链接，保留普通标题中的序号和分隔符。
function conversationTitle(title: string) {
  if (!/^#{1,6}\s|\[[^\]]*\]\(/.test(title)) return title;
  return stripMarkdownSummary(title) || '查看会话';
}

export function ConversationSearchDialog({ onClose }: { onClose: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  const [scope, setScope] = useState('all');
  const [restoringId, setRestoringId] = useState('');
  const [error, setError] = useState('');
  const [revision, reload] = useState(0);
  const { version, refresh } = useWorkspace();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [input]);

  const rows = usePagedResource<ConversationResult>(
    `/api/conversations/page?q=${encodeURIComponent(query)}&archived=${scope}`,
    version + revision,
  );
  const errorScope = useRef(0);
  useEffect(() => { errorScope.current += 1; setError(''); }, [scope, query]);
  function closeOnNavigate(event: MouseEvent<HTMLAnchorElement>) {
    if (!(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0)) onClose();
  }
  async function restore(id: string) {
    if (restoringId) return;
    const current = errorScope.current;
    setRestoringId(id);
    setError('');
    try {
      await patchConversation(id, { archived: false });
      refresh();
      reload((n) => n + 1);
    } catch (failure) {
      if (current === errorScope.current) setError(messageOf(failure));
    } finally {
      setRestoringId('');
    }
  }
  return (
    <Dialog
      title="搜索全部会话"
      size="medium"
      neutralBackdrop
      scrollBody={false}
      onClose={onClose}
      footerStart={
        <span className="tabular-nums">
          {rows.loading && !rows.data.length
            ? '正在搜索会话…'
            : rows.error && !rows.data.length
              ? '搜索暂不可用'
              : `已加载 ${rows.data.length}${rows.total == null ? '' : ' / 共 ' + rows.total} 条会话`}
        </span>
      }
      footer={
        <>
          {rows.next && (
            <Button
              variant="secondary"
              compact
              className="max-md:min-h-9"
              disabled={rows.loading}
              onClick={() => void rows.loadMore()}
            >
              加载更多会话
            </Button>
          )}
          <Link
            className="button button-secondary button-compact max-md:min-h-9"
            to="/?draft=new"
            onClick={closeOnNavigate}
          >
            开始新对话
          </Link>
        </>
      }
    >
      <div className="shrink-0 border-b border-line bg-canvas px-5 py-3 max-md:px-4">
        <form
          className="flex items-center gap-2 rounded-lg border border-line bg-white py-1 pr-2 pl-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-[#d7e8e2]"
          onSubmit={(event) => {
            event.preventDefault();
            setQuery(input.trim());
          }}
        >
          <Search size={16} className="shrink-0 text-muted" aria-hidden="true" />
          <input
            ref={field}
            aria-label="搜索会话标题和正文"
            type="search"
            value={input}
            maxLength={200}
            placeholder="搜索标题、你的消息和 AI 回答"
            onChange={(event) => setInput(event.target.value)}
            className="min-w-0 flex-1 border-0! px-0! py-1! text-[13.5px]! shadow-none! outline-none!"
          />
          <Button type="submit" variant="secondary" compact className="max-md:min-h-9">
            搜索
          </Button>
        </form>
        <div role="group" aria-label="归档范围" className="mt-2.5 flex flex-wrap gap-1">
          {Object.entries({ all: '全部（含已归档）', active: '仅活跃', only: '仅已归档' }).map(
            ([key, label]) => (
              <Button
                key={key}
                compact
                variant="secondary"
                aria-pressed={scope === key}
                onClick={() => setScope(key)}
                className="min-h-8 aria-pressed:border-[#cde0d8] aria-pressed:bg-[#eef5f2] aria-pressed:font-semibold aria-pressed:text-brand max-md:min-h-9 max-md:px-2"
              >
                {label}
              </Button>
            ),
          )}
        </div>
      </div>
      <div className="scrollbar-subtle min-h-[min(240px,28dvh)] overflow-y-auto overscroll-contain px-3.5 py-2">
        <ErrorBox message={error} />
        <ErrorBox message={rows.error} />
        {rows.error && (
          <Button
            variant="secondary"
            className="max-md:min-h-9"
            onClick={() => reload((n) => n + 1)}
          >
            重新加载
          </Button>
        )}
        {rows.notice && (
          <p role="status" className="text-sm text-muted">
            {rows.notice}
          </p>
        )}
        {rows.data.map((row) => {
          const to =
            '/chat/' +
            row.id +
            (row.match_message_id ? '?message=' + encodeURIComponent(row.match_message_id) : '');
          return (
            <article
              key={row.id}
              className="flex flex-wrap items-start justify-between gap-2.5 border-b border-line px-2.5 py-3 last:border-0"
            >
              <div className="min-w-0 flex-[1_1_320px] [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    className="min-w-0 text-[13.5px] font-semibold text-ink hover:text-brand"
                    to={to}
                    onClick={closeOnNavigate}
                  >
                    {conversationTitle(row.title)}
                  </Link>
                  {row.archived_at && <StatusPill>已归档</StatusPill>}
                </div>
                {row.excerpt && (
                  <Link
                    className="mt-1 line-clamp-3 text-[12.5px] leading-normal whitespace-pre-wrap text-control hover:text-ink"
                    to={to}
                    onClick={closeOnNavigate}
                  >
                    {stripMarkdownSummary(row.excerpt) ||
                      (row.match_message_id ? '查看匹配消息' : '查看会话内容')}
                  </Link>
                )}
                {row.activity_at && (
                  <time
                    className="mt-1 block text-xs text-muted tabular-nums"
                    dateTime={row.activity_at}
                  >
                    {new Date(row.activity_at).toLocaleString('zh-CN')}
                  </time>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {row.archived_at && (
                  <Button
                    variant="secondary"
                    compact
                    className="min-h-8 max-md:min-h-9"
                    disabled={!!restoringId}
                    onClick={() => void restore(row.id)}
                  >
                    {restoringId === row.id ? '恢复中…' : '恢复'}
                  </Button>
                )}
                <Link
                  className="button button-quiet button-compact min-h-8 max-md:min-h-9"
                  to={to}
                  onClick={closeOnNavigate}
                >
                  打开
                </Link>
              </div>
            </article>
          );
        })}
        {rows.loading && <Loading />}
        {!rows.loading && !rows.error && !rows.data.length && (
          <Empty title="没有找到匹配的会话">
            可以换一个标题或正文关键词，或切换上方的归档范围。
          </Empty>
        )}
      </div>
    </Dialog>
  );
}
