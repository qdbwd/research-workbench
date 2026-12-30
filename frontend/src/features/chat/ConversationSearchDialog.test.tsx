import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationSearchDialog } from './ConversationSearchDialog';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (id: string) => ({
  id,
  title: `会话${id}`,
  excerpt: `正文${id}`,
  activity_at: null,
  match_message_id: 'hit-' + id,
});

it('searches visible text and links the excerpt to its exact message', async () => {
  const fetcher = vi.fn(async (url: string) =>
    Response.json({
      items: url.includes('q=%E7%9B%AE%E6%A0%87') ? [row('match')] : [row('initial')],
      next_cursor: null,
    }),
  );
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter>
      <ConversationSearchDialog onClose={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByText('会话initial');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '目标' } });
  fireEvent.submit(screen.getByRole('searchbox').closest('form')!);
  await screen.findByText('会话match');
  expect(screen.getByRole('link', { name: '正文match' })).toHaveAttribute(
    'href',
    '/chat/match?message=hit-match',
  );
  expect(screen.queryByText('会话initial')).not.toBeInTheDocument();
});

it('restarts a changed directory instead of appending stale results', async () => {
  let reads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('cursor='))
        return Response.json({ code: 'cursor_stale', detail: '活动顺序已变化' }, { status: 409 });
      reads += 1;
      return Response.json({
        items: [row(reads === 1 ? 'old' : 'updated')],
        next_cursor: reads === 1 ? 'cursor' : null,
      });
    }),
  );
  render(
    <MemoryRouter>
      <ConversationSearchDialog onClose={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByText('会话old');
  fireEvent.click(screen.getByText('加载更多会话'));
  await screen.findByText('会话updated');
  await waitFor(() => expect(screen.queryByText('会话old')).not.toBeInTheDocument());
  expect(screen.getByRole('status')).toHaveTextContent('重新加载');
});

it('全量搜索按归档状态过滤，独立恢复按钮防重入并反馈失败', async () => {
  let finish!: (value: Response) => void;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) =>
    options?.method === 'PATCH'
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : Response.json({ items: [{ ...row('old'), archived_at: '2026-12-01' }], total: 1 }),
  );
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter>
      <ConversationSearchDialog onClose={vi.fn()} />
    </MemoryRouter>,
  );
  const title = await screen.findByText('会话old');
  expect(fetcher.mock.calls[0][0]).toContain('archived=all');
  expect(title).toHaveAttribute('href', '/chat/old?message=hit-old');
  expect(screen.getByText(/已加载 1.*共 1/)).toBeVisible();
  fireEvent.click(screen.getByText('仅已归档'));
  const restore = await screen.findByRole('button', { name: '恢复' });
  expect(restore.closest('a,[role=button]')).toBeNull();
  expect(restore.closest('article')).toContainElement(screen.getByText('打开'));
  fireEvent.click(restore);
  fireEvent.click(restore);
  expect(restore).toBeDisabled();
  expect(restore).toHaveTextContent('恢复中');
  expect(fetcher.mock.calls.filter(([, o]) => o?.method === 'PATCH')).toHaveLength(1);
  finish(Response.json({ detail: '恢复失败' }, { status: 409 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('恢复失败');
  expect(restore).toBeEnabled();
});

it('修饰键或非主键点击四类导航链接均保留弹窗，普通点击才关闭', async () => {
  const close = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ items: [row('result')] }));
  render(<MemoryRouter><ConversationSearchDialog onClose={close} /></MemoryRouter>);
  await screen.findByText('会话result');
  for (const name of ['会话result', '正文result', '打开', '开始新对话']) {
    const link = screen.getByRole('link', { name });
    // 只阻止 jsdom 默认跨页；React 仍会处理本次点击。
    link.addEventListener('click', (event) => event.preventDefault());
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])
      fireEvent.click(link, options);
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(close).toHaveBeenCalledTimes(1);
    close.mockClear();
  }
});

it('切换查询或归档范围时不再显示上一列表的恢复错误', async () => {
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => init?.method === 'PATCH'
    ? Response.json({ detail: '旧恢复失败' }, { status: 409 })
    : Response.json({ items: [{ ...row('old'), archived_at: '2026-12-01' }] }));
  render(<MemoryRouter><ConversationSearchDialog onClose={vi.fn()} /></MemoryRouter>);
  for (const change of ['scope', 'query']) {
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('旧恢复失败');
    if (change === 'scope') fireEvent.click(screen.getByRole('button', { name: '仅已归档' }));
    else fireEvent.change(screen.getByRole('searchbox'), { target: { value: '其他关键词' } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  }
});
