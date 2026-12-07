import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { WorkspaceContext } from '../../shared/state/workspace';
import { BackgroundDeletions } from './BackgroundDeletions';
import { ConversationLink } from './ConversationLink';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const chat = { id: 'chat', title: '待管理的会话' };
const project = { id: 'project', name: '归属项目', pinned: false };
const preview = {
  title: chat.title,
  state: 'active',
  version: 'a'.repeat(64),
  eligible: true,
  blockers: [],
  counts: { messages: 4, runs: 2 },
  preserved: ['长期记忆正文'],
};

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function show(path: string, response?: (url: string, options?: RequestInit) => Response) {
  const refresh = vi.fn();
  const onMove = vi.fn(async () => {});
  const requests = vi.fn(async (url: string, options?: RequestInit) =>
    response?.(url, options) ?? Response.json(url.endsWith('/deletion-preview') ? preview : { status: 'pending' }),
  );
  vi.stubGlobal('fetch', requests);
  render(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={{ version: 0, refresh }}>
        <BackgroundDeletions>
          <ConversationLink chat={chat} projects={[project]} onMove={onMove} />
          <Location />
        </BackgroundDeletions>
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
  return { refresh, requests, onMove, user: userEvent.setup() };
}

it.each([
  { path: '/chat/chat', destination: '/', opener: 'contextmenu' },
  { path: '/chat/other', destination: '/chat/other', opener: 'button' },
])(
  'confirms sidebar deletion from $path and navigates only for the current chat',
  async ({ path, destination, opener }) => {
    const { refresh, requests, user } = show(path);
    if (opener === 'contextmenu')
      fireEvent.contextMenu(screen.getByRole('link', { name: chat.title }));
    else await user.click(screen.getByRole('button', { name: `会话“${chat.title}”的选项` }));
    expect(screen.getByRole('menuitem', { name: '重命名' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: '永久删除' }));
    await screen.findByText(/知识库文档与草稿、材料库、交付文件、研发任务与长期记忆均不受影响/);
    expect(requests).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: 'DELETE' }),
    );
    await user.click(screen.getByRole('button', { name: '确认删除会话' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(requests).toHaveBeenCalledWith(
      '/api/conversations/chat',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ expected_version: preview.version }),
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByTestId('location').textContent).toBe(destination);
    expect(localStorage.getItem('knowledgeops:pending-conversation-deletions')).toBeNull();
  },
);

it('opens deletion with the keyboard and cancels without deleting or leaving the conversation', async () => {
  const { refresh, requests, user } = show('/chat/chat');
  const link = screen.getByRole('link', { name: chat.title });
  link.focus();
  await user.keyboard('{Shift>}{F10}{/Shift}');
  expect(screen.getByRole('menuitem', { name: '重命名' })).toHaveFocus();
  await user.keyboard('{End}{Enter}');
  await screen.findByText(/知识库文档与草稿、材料库、交付文件、研发任务与长期记忆均不受影响/);
  await user.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(link).toHaveFocus());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByTestId('location')).toHaveTextContent('/chat/chat');
  expect(requests).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(refresh).not.toHaveBeenCalled();
});

it('patches pin, manual unread and archive through the conversation controls', async () => {
  const { refresh, requests, user } = show('/chat/chat');
  await user.click(screen.getByRole('button', { name: '置顶会话' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  fireEvent.contextMenu(screen.getByRole('link', { name: chat.title }));
  await user.click(screen.getByRole('menuitem', { name: '标记为未读' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole('button', { name: '归档会话' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
  expect(requests.mock.calls.map(([url, options]) => [url, options?.method, options?.body])).toEqual([
    ['/api/conversations/chat', 'PATCH', '{"pinned":true}'],
    ['/api/conversations/chat', 'PATCH', '{"manual_unread":true}'],
    ['/api/conversations/chat', 'PATCH', '{"archived":true}'],
  ]);
  expect(screen.getByTestId('location')).toHaveTextContent('/chat/chat');
});

it('opens the project submenu from the keyboard and moves the conversation in one step', async () => {
  const { onMove, user } = show('/chat/chat');
  screen.getByRole('link', { name: chat.title }).focus();
  await user.keyboard('{Shift>}{F10}{/Shift}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowRight}');
  expect(screen.getByRole('menuitem', { name: project.name })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onMove).toHaveBeenCalledWith(chat, project.id);
  expect(screen.queryByRole('menu', { name: '会话选项' })).not.toBeInTheDocument();
});

it('uses pointer submenus to copy a link and ID and opens the same chat separately', async () => {
  const { user } = show('/chat/chat');
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
  const trigger = screen.getByRole('button', { name: `会话“${chat.title}”的选项` });
  await user.click(trigger);
  await user.hover(screen.getByRole('menuitem', { name: '复制' }));
  await user.click(screen.getByRole('menuitem', { name: '复制会话链接' }));
  expect(writeText).toHaveBeenCalledWith(new URL('/chat/chat', window.location.origin).href);
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: '复制' }));
  await user.click(screen.getByRole('menuitem', { name: '复制会话 ID' }));
  expect(writeText).toHaveBeenCalledWith(chat.id);
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: '在新窗口中打开' }));
  expect(openWindow).toHaveBeenCalledWith(new URL('/chat/chat', window.location.origin).href, '_blank', 'noopener,noreferrer');
  expect(screen.getByTestId('location')).toHaveTextContent('/chat/chat');
});

it('retries a failed fork with the same request key and opens the returned conversation', async () => {
  let attempts = 0;
  const { refresh, requests, user } = show('/chat/chat', () => {
    attempts += 1;
    return attempts === 1
      ? Response.json({ detail: '网络中断，请重试' }, { status: 503 })
      : Response.json({ id: 'fork', title: '分支', message_count: 1 }, { status: 201 });
  });
  const openMenu = () => fireEvent.contextMenu(screen.getByRole('link', { name: chat.title }));
  openMenu();
  await user.click(screen.getByRole('menuitem', { name: '分支会话' }));
  await screen.findByText('网络中断，请重试');
  openMenu();
  await user.click(screen.getByRole('menuitem', { name: '分支会话' }));
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/chat/fork'));
  expect(refresh).toHaveBeenCalledOnce();
  const first = requests.mock.calls[0];
  expect(first?.[0]).toBe('/api/conversations/chat/fork');
  expect(JSON.parse(String(first?.[1]?.body)).request_key).toEqual(expect.any(String));
  expect(requests.mock.calls[1]?.[1]?.body).toBe(first?.[1]?.body);
});
