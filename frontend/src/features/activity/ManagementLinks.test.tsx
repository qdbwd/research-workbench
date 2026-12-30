import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { FailedDeletionsCard } from '../system/FailedDeletionsCard';
import { ApplicationActivity, ManagementActivity } from './ApplicationActivity';
import { WorkspaceContext } from '../../shared/state/workspace';
import { MCPCleanup, MCPPreparations } from '../mcp/MCPManagementPanels';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const asset = { id: 'old', target_kind: 'source', target_id: null, kind: 'deletion', status: 'failed',
  label: '旧材料清理', href: '/system?deletion=old', attention: true };

function show(path = '/system') {
  const refresh = vi.fn();
  render(<MemoryRouter initialEntries={[path]}>
    <WorkspaceContext.Provider value={{ version: 0, refresh }}>
      <ApplicationActivity version={0}><FailedDeletionsCard /><ManagementActivity /></ApplicationActivity>
    </WorkspaceContext.Provider>
  </MemoryRouter>);
  return refresh;
}

it('opens an older failure by read-only lookup, retries only on demand and clears the card', async () => {
  let completed = false;
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.startsWith('/api/activity?')) return Response.json({});
    if (url.startsWith('/api/activity/management?kind=deletion')) return Response.json({ items: [], next_cursor: null });
    if (options?.method === 'POST') completed = true;
    return Response.json({ ...asset, target_id: 'source-identity', status: completed ? 'completed' : 'failed', summary: { title: asset.label } });
  });
  vi.stubGlobal('fetch', requests);
  const refresh = show('/system?deletion=old');
  const row = within(await screen.findByLabelText('选中的删除记录'));
  expect(row.getByText(/旧材料清理/)).toBeVisible();
  expect(row.getByText('材料')).toBeVisible();
  expect(requests.mock.calls.some(([url]) => url === '/api/asset-deletions/old')).toBe(true);
  expect(requests.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  fireEvent.click(row.getByRole('button', { name: '重试清理' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(requests.mock.calls.filter(([, options]) => options?.method === 'POST').map(([url]) => url))
    .toEqual(['/api/asset-deletions/old/retry']);
  await waitFor(() => expect(screen.queryByLabelText('后台清理异常')).toBeNull());
});

it('keeps completed jobs out and routes legacy deletion notices to system without changing MCP', async () => {
  const items = [asset, { ...asset, id: 'done', status: 'completed', label: '已删材料', href: '/sources' },
    { ...asset, id: 'tool', kind: 'mcp', href: '/mcp?cleanup=tool' }];
  const requests = vi.fn(async () => Response.json({ management: { items } }));
  vi.stubGlobal('fetch', requests);
  show();
  const card = within(await screen.findByLabelText('后台清理异常'));
  expect(card.queryByText('已删材料')).toBeNull();
  expect(card.getAllByRole('button', { name: '重试清理' })).toHaveLength(1);
  expect(screen.getAllByRole('link').map(a => a.getAttribute('href')))
    .toEqual(['/system?deletion=old', '/system', '/mcp?cleanup=tool']);
  expect(requests).toHaveBeenCalledOnce();
});

it('pages on demand, deduplicates failures and reports retry errors in Chinese inside the card', async () => {
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') return Response.json({ detail: 'POST /api/asset-deletions/old/retry' }, { status: 500 });
    if (url.startsWith('/api/activity?')) return Response.json({ management: { items: [asset], truncated: true } });
    if (url.includes('cursor=next')) return Response.json({ items: [{ ...asset, id: 'other', target_kind: 'draft' }], next_cursor: null });
    return Response.json({ items: [asset], next_cursor: 'next' });
  });
  vi.stubGlobal('fetch', requests);
  show();
  const section = await screen.findByLabelText('后台清理异常');
  const card = within(section);
  expect(requests).toHaveBeenCalledOnce();
  fireEvent.click(card.getByText('查看全部未完成清理'));
  fireEvent.click(await card.findByText('加载更多'));
  expect(await card.findByText('草稿')).toBeVisible();
  const retry = card.getAllByText('重试清理');
  expect(retry).toHaveLength(2);
  fireEvent.click(retry[0]);
  expect(card.getByText('重试中…')).toBeDisabled();
  expect(await card.findByRole('alert')).toBeVisible();
  expect(section).not.toHaveTextContent('/api/');
});

it('resolves an older conversation through read-only fallback and clears the selection without a retry', async () => {
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    expect(options?.method).toBeUndefined();
    if (url.startsWith('/api/activity?')) return Response.json({});
    if (url.startsWith('/api/activity/management?kind=deletion')) return Response.json({ items: [], next_cursor: null });
    if (url === '/api/asset-deletions/chat') return Response.json({}, { status: 404 });
    if (url === '/api/conversations/chat/deletion')
      return Response.json({ id: 'job', status: 'failed', summary: { title: '旧会话' } });
    throw Error('意外请求');
  });
  vi.stubGlobal('fetch', requests);
  show('/system?deletion=chat');
  expect(await screen.findByText('会话')).toBeVisible();
  expect(screen.getByText(/旧会话/)).toBeVisible();
  expect(screen.getByText('重试清理')).toBeEnabled();
  fireEvent.click(screen.getByText('清除选择'));
  expect(screen.queryByLabelText('后台清理异常')).toBeNull();
  expect(requests).toHaveBeenCalledTimes(4);
});

it('only reports completion for a selected tombstone and never offers another retry', async () => {
  const requests = vi.fn(async (url: string) => {
    if (url.startsWith('/api/activity?')) return Response.json({});
    if (url.startsWith('/api/activity/management')) return Response.json({ items: [], next_cursor: null });
    if (url === '/api/asset-deletions/chat') return Response.json({}, { status: 404 });
    return Response.json({ id: null, status: 'completed', summary: {} });
  });
  vi.stubGlobal('fetch', requests);
  show('/system?deletion=chat');
  expect(await screen.findByText('清理已完成，仍有依赖的内容已保留。')).toBeVisible();
  expect(screen.queryByText('重试清理')).toBeNull();
  fireEvent.click(screen.getByText('清除选择'));
  expect(screen.queryByLabelText('后台清理异常')).toBeNull();
});

it('ignores truncated MCP-only summaries without fetching deletions', async () => {
  const requests = vi.fn(async () => Response.json({ management: {
    items: [{ ...asset, kind: 'mcp', href: '/mcp?cleanup=tool' }], truncated: true,
  } }));
  vi.stubGlobal('fetch', requests);
  show();
  await screen.findByText('查看全部后台操作');
  expect(screen.queryByLabelText('后台清理异常')).toBeNull();
  expect(requests).toHaveBeenCalledOnce();
});

it('opens the original MCP preparation and cleanup controls from stable operation links', async () => {
  const requests = vi.fn(async (url: string) => {
    if (url === '/api/mcp/operations/old') return Response.json({ id: 'old', status: 'failed', attempts: 1,
      parameters: { name: '旧准备操作', installation: { manager: 'npm', packages: ['sample'], entrypoint: null } }, result: {} });
    if (url === '/api/mcp/cleanup/clean') return Response.json({ id: 'clean', name: '旧清理操作', status: 'failed', result: {} });
    return Response.json([]);
  });
  vi.stubGlobal('fetch', requests);
  render(<MemoryRouter initialEntries={['/mcp?operation=old&cleanup=clean']}>
    <MCPPreparations version={0} changed={() => {}} /><MCPCleanup version={0} />
  </MemoryRouter>);
  expect(await screen.findByText('旧准备操作')).toBeVisible();
  expect(await screen.findByText('旧清理操作')).toBeVisible();
  expect(screen.getByRole('button', { name: '重新准备依赖' })).toBeVisible();
  expect(screen.getByRole('button', { name: '重新检查并清理' })).toBeVisible();
});

it('treats an expired deletion link with two 404s as having nothing to retry', async () => {
  const details: string[] = [];
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    expect(options?.method).toBeUndefined();
    if (url.startsWith('/api/activity?')) return Response.json({});
    if (url.startsWith('/api/activity/management?kind=deletion')) return Response.json({ items: [], next_cursor: null });
    if (url === '/api/asset-deletions/expired-id' || url === '/api/conversations/expired-id/deletion') {
      details.push(url);
      return Response.json({ detail: '记录不存在' }, { status: 404 });
    }
    throw Error('意外请求');
  });
  vi.stubGlobal('fetch', requests);
  show('/system?deletion=expired-id');
  await waitFor(() => {
    expect(details).toEqual(['/api/asset-deletions/expired-id', '/api/conversations/expired-id/deletion']);
    expect(screen.getByRole('button', { name: '刷新进度' })).toBeEnabled();
  });
  const card = within(screen.getByRole('region', { name: '后台清理异常' }));
  expect.soft(card.queryByRole('alert')).not.toBeInTheDocument();
  expect(card.getByRole('status')).toHaveTextContent('所选清理当前无需重试。');
  expect(card.queryByRole('button', { name: '重试清理' })).not.toBeInTheDocument();
});
