import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { WorkspaceContext } from '../../shared/state/workspace';
import { BackgroundDeletions } from './BackgroundDeletions';
import { ConversationDirectory } from './ConversationDirectory';

const project = { id: 'work', name: '值班复盘', pinned: false };
const rows = Array.from({ length: 6 }, (_, index) => ({
  id: `chat-${index + 1}`, title: `轮班核对 ${index + 1}`, project_id: project.id,
}));
const archived = { id: 'history', title: '早期测试记录', archived_at: '2026-11-29T00:00:00Z' };

function TestDirectory() {
  const [version, setVersion] = useState(0);
  return (
    <MemoryRouter>
      <WorkspaceContext.Provider value={{ version, refresh: () => setVersion(value => value + 1) }}>
        <BackgroundDeletions><ConversationDirectory /></BackgroundDeletions>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

function setup() {
  let projects = [project];
  let archiveRows = [archived];
  let projectRows = rows;
  const requests = vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost');
    if (path.pathname === '/api/conversation-projects') return Response.json({ items: projects });
    if (path.pathname === '/api/conversation-projects/work/archive-conversations') {
      projectRows = rows.slice(0, 1);
      return Response.json({ project_id: project.id, archived_count: 5, skipped_active_count: 1, archived_ids: rows.slice(1).map(row => row.id) });
    }
    if (path.pathname === '/api/conversation-projects/work') {
      if (options.method === 'DELETE') {
        projects = [];
        return new Response(null, { status: 204 });
      }
      projects = [{ ...projects[0], ...JSON.parse(String(options.body)) }];
      return Response.json(projects[0]);
    }
    if (path.pathname === '/api/conversations/history' && options.method === 'PATCH') {
      archiveRows = [];
      return Response.json({ ...archived, archived_at: null });
    }
    if (path.pathname === '/api/conversations/history/deletion-preview') {
      return Response.json({ title: archived.title, state: 'active', version: 'b'.repeat(64),
        eligible: true, blockers: [], counts: { messages: 1, runs: 1 }, preserved: [] });
    }
    if (path.pathname === '/api/conversations/history' && options.method === 'DELETE') {
      archiveRows = [];
      return Response.json({ status: 'completed' });
    }
    if (path.pathname === '/api/conversations/page') {
      const scope = path.searchParams.get('project');
      const query = path.searchParams.get('q') || '';
      const items = path.searchParams.get('archived') === 'only' ? archiveRows
        : scope === project.id ? projectRows : [];
      const filtered = items.filter(row => row.title.includes(query));
      return Response.json({ items: filtered, total: filtered.length, next_cursor: null });
    }
    return Response.json({ detail: 'Test fixture route missing' }, { status: 500 });
  });
  vi.stubGlobal('fetch', requests);
  const view = render(<TestDirectory />);
  return { ...view, requests, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('offers inline new chat, shows five rows initially and restores a project expansion on remount', async () => {
  const { unmount, user } = setup();
  const heading = await screen.findByRole('button', { name: project.name });
  expect(screen.getByRole('link', { name: '在项目中新建会话' })).toHaveAttribute('href', '/?draft=new&project=work');
  await user.click(heading);
  const projectChats = screen.getByRole('region', { name: '值班复盘内的会话' });
  await within(projectChats).findByRole('link', { name: rows[0].title });
  expect(within(projectChats).getAllByRole('link')).toHaveLength(5);
  await user.click(within(projectChats).getByRole('button', { name: /展开显示/ }));
  expect(within(projectChats).getAllByRole('link')).toHaveLength(6);
  unmount();
  render(<TestDirectory />);
  expect(await screen.findByRole('link', { name: rows[0].title })).toBeInTheDocument();
});

it('filters titles in collapsed projects and loads the archived drawer only when opened', async () => {
  const { requests, user } = setup();
  expect(requests.mock.calls.some(([url]) => url.includes('archived=only'))).toBe(false);
  expect(screen.queryByRole('link',{name:'查看全部会话'})).toBeNull();
  await user.click(screen.getByRole('button', { name: '筛选项目或会话' }));
  const search = screen.getByRole('searchbox', { name: '筛选项目或会话' });
  await user.type(search, rows[5].title);
  expect(await screen.findByRole('link', { name: rows[5].title })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: rows[0].title })).not.toBeInTheDocument();
  await user.clear(search);
  await user.type(search, project.name);
  await screen.findByRole('link', { name: rows[0].title });
  expect(within(screen.getByRole('region', { name: '值班复盘内的会话' })).getAllByRole('link')).toHaveLength(6);
  await user.click(screen.getByRole('button', { name: '筛选项目或会话' }));
  await user.click(screen.getByRole('button', { name: /^已归档/ }));
  expect(await screen.findByRole('link', { name: archived.title })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '恢复会话' }));
  await waitFor(() => expect(screen.queryByRole('link', { name: archived.title })).not.toBeInTheDocument());
  expect(requests).toHaveBeenCalledWith('/api/conversations/history', expect.objectContaining({
    method: 'PATCH', body: '{"archived":false}',
  }));
});

it('requires the normal deletion preview when permanently deleting an archived conversation', async () => {
  const { requests, user } = setup();
  await user.click(screen.getByRole('button', { name: /^已归档/ }));
  await screen.findByRole('link', { name: archived.title });
  await user.click(within(screen.getByRole('group', { name: archived.title })).getByRole('button', { name: `会话“${archived.title}”的选项` }));
  await user.click(screen.getByRole('menuitem', { name: '永久删除' }));
  const confirmation = screen.getByRole('dialog', { name: '删除会话' });
  await within(confirmation).findByText(/聊天记录和执行过程无法恢复/);
  expect(requests.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  await user.click(within(confirmation).getByRole('button', { name: '确认删除会话' }));
  await waitFor(() => expect(screen.queryByRole('link', { name: archived.title })).not.toBeInTheDocument());
  expect(requests).toHaveBeenCalledWith('/api/conversations/history', expect.objectContaining({
    method: 'DELETE', body: JSON.stringify({ expected_version: 'b'.repeat(64) }),
  }));
});

it('uses the compact project context menu for pin, edit, batch archive and confirmed removal', async () => {
  const { requests, user } = setup();
  fireEvent.contextMenu(await screen.findByRole('button', { name: project.name }));
  await user.click(screen.getByRole('menuitem', { name: '置顶' }));
  await waitFor(() => expect(requests).toHaveBeenCalledWith('/api/conversation-projects/work', expect.objectContaining({ body: '{"pinned":true}' })));
  const openMenu = async (name: string) => user.click(await screen.findByRole('button', { name: `项目“${name}”的操作` }));
  await openMenu(project.name);
  await user.click(screen.getByRole('menuitem', { name: '编辑' }));
  const editor = screen.getByRole('dialog', { name: '编辑项目' });
  await user.clear(within(editor).getByRole('textbox', { name: '项目名称' }));
  await user.type(within(editor).getByRole('textbox', { name: '项目名称' }), '更新后的项目');
  await user.click(within(editor).getByRole('button', { name: '保存' }));
  await openMenu('更新后的项目');
  await user.click(screen.getByRole('menuitem', { name: '归档聊天' }));
  expect(await screen.findByText('已归档 5 个会话，跳过 1 个有进行中任务的会话。')).toBeInTheDocument();
  await openMenu('更新后的项目');
  await user.click(screen.getByRole('menuitem', { name: '移除项目' }));
  const confirmation = screen.getByRole('dialog', { name: '移除项目' });
  expect(requests.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  expect(within(confirmation).getByRole('button', { name: '确认移除' })).toHaveClass('button-danger');
  await user.click(within(confirmation).getByRole('button', { name: '确认移除' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '更新后的项目' })).not.toBeInTheDocument());
});
