import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceContext } from '../../shared/state/workspace';
import { KnowledgePage } from './KnowledgePage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderList(actionResult: Promise<Response> | (() => Promise<Response>)) {
  const refresh = vi.fn();
  const post = vi.fn();
  const active = [
    { id: 'doc-1', version_id: 'v1', title: '发布文章', archived: false },
    { id: 'doc-2', version_id: 'v2', title: '另篇文章', archived: false },
    { id: 'doc-3', title: '缺少版本', archived: false },
  ];
  const archived = { document_id: 'doc-4', version_id: 'v4', title: '历史文章', archived: true };
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    if (path === '/api/asset-deletions?kind=knowledge') return Response.json([]);
    if (path === '/api/knowledge?query=&include_archived=false') return Response.json(active);
    if (path === '/api/knowledge?query=&include_archived=true') return Response.json([...active, archived]);
    if (path === '/api/knowledge?query=%E5%8F%91%E5%B8%83&include_archived=false') return Response.json([active[0]]);
    if (options?.method === 'POST') {
      post(path, JSON.parse(String(options.body)));
      return typeof actionResult === 'function' ? actionResult() : actionResult;
    }
    throw new Error('未预期请求：' + path);
  });
  const view = render(
    <WorkspaceContext.Provider value={{ version: 0, refresh }}>
      <MemoryRouter initialEntries={['/knowledge']}>
        <Routes>
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/knowledge/reviews/draft-1" element={<h1>审阅草稿</h1>} />
        </Routes>
      </MemoryRouter>
    </WorkspaceContext.Provider>,
  );
  return { post, refresh, rerender: view.rerender };
}

it.each([
  { action: 'archive', label: '归档文章：发布文章', id: 'doc-1', version: 'v1' },
  { action: 'restore', label: '恢复文章：历史文章', id: 'doc-4', version: 'v4' },
])('requests $action against the listed version and opens the review draft', async ({ action, label, id, version }) => {
  const user = userEvent.setup();
  const { post, refresh } = renderList(Promise.resolve(Response.json({ id: 'draft-1' }, { status: 201 })));
  await screen.findByRole('button', { name: '归档文章：发布文章' });
  expect(screen.queryByRole('button', { name: '恢复文章：历史文章' })).not.toBeInTheDocument();
  if (action === 'restore') await user.click(screen.getByRole('checkbox', { name: '含归档（仅浏览）' }));
  const button = await screen.findByRole('button', { name: label });
  expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  await user.click(button);
  expect(await screen.findByRole('heading', { name: '审阅草稿' })).toBeInTheDocument();
  expect(post).toHaveBeenCalledExactlyOnceWith('/api/knowledge/' + id + '/actions', {
    action, request_key: expect.stringMatching(/^[0-9a-f-]{36}$/), base_version_id: version,
    restore_version_id: action === 'restore' ? version : null,
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('blocks duplicates and missing versions, keeps other rows available and reports a version conflict', async () => {
  const user = userEvent.setup();
  let finish!: (value: Response) => void;
  const { post, refresh } = renderList(new Promise((resolve) => { finish = resolve; }));
  const archive = await screen.findByRole('button', { name: '归档文章：发布文章' });
  expect(screen.getByRole('button', { name: '归档文章：缺少版本' })).toBeDisabled();
  await user.click(archive);
  expect(archive).toBeDisabled();
  expect(screen.getByRole('button', { name: '归档文章：另篇文章' })).toBeEnabled();
  await user.click(archive);
  expect(post).toHaveBeenCalledTimes(1);
  finish(Response.json({ detail: '文章版本冲突' }, { status: 409 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('文章版本冲突');
  expect(archive).toBeEnabled();
  expect(refresh).not.toHaveBeenCalled();
});

it('clears stale action errors when archived filter, search query, or workspace version changes', async () => {
  const user = userEvent.setup();
  const { rerender, refresh } = renderList(() => Promise.resolve(Response.json({ detail: '文章版本冲突' }, { status: 409 })));

  // 1. 切换含归档勾选清空报错
  await user.click(await screen.findByRole('button', { name: '归档文章：发布文章' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('文章版本冲突');
  await user.click(screen.getByRole('checkbox', { name: '含归档（仅浏览）' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  // 2. 切回默认后再次触发报错，提交新检索词清空报错
  await user.click(screen.getByRole('checkbox', { name: '含归档（仅浏览）' }));
  await user.click(await screen.findByRole('button', { name: '归档文章：发布文章' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('文章版本冲突');
  await user.type(screen.getByRole('searchbox', { name: '检索知识库' }), '发布');
  await user.click(screen.getByRole('button', { name: '检索' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  // 3. 再次触发报错，工作区 version 递增刷新清空报错
  await user.click(await screen.findByRole('button', { name: '归档文章：发布文章' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('文章版本冲突');
  rerender(
    <WorkspaceContext.Provider value={{ version: 1, refresh }}>
      <MemoryRouter initialEntries={['/knowledge']}>
        <Routes>
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/knowledge/reviews/draft-1" element={<h1>审阅草稿</h1>} />
        </Routes>
      </MemoryRouter>
    </WorkspaceContext.Provider>,
  );
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
