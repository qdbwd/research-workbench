import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChatPage } from './ChatPage';
import { testSnapshot, testTurn } from './thread/testSnapshot';
import type { ThreadSnapshot } from './thread/threadStore';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows resume on an empty paused composer and sends a new message once typed', async () => {
  const actions: { url: string; body: Record<string, unknown> }[] = [];
  const paused = testTurn({ id: 'paused', conversation_id: 'pause-chat', status: 'paused', generation: 4, task: '原任务' });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/client-state') return Response.json({ namespace: 'guide-resume-unit', contract_version: 1 });
    if (url.includes('/runtime-settings')) return Response.json({ revision: 0, permission_mode: 'ask', reasoning_effort: 'default' });
    if (options?.method === 'POST') {
      actions.push({ url, body: JSON.parse(String(options.body)) });
      return Response.json({ id: 'new-turn', generation: 1, status: 'queued' });
    }
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('pause-chat', { turns: [paused] }));
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  }));
  render(<MemoryRouter initialEntries={['/chat/pause-chat']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  expect(await screen.findByRole('button', { name: '继续任务' })).toBeVisible();
  const user = userEvent.setup();
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '缩小结论范围');
  expect(screen.queryByRole('button', { name: '继续任务' })).not.toBeInTheDocument();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(actions).toMatchObject([{
    url: '/api/conversations/pause-chat/messages',
    body: { request_key: expect.any(String), replace_paused_run_id: 'paused', replace_paused_generation: 4, content: '缩小结论范围' },
  }]));
  await waitFor(() => expect(input).toHaveValue(''));
});

it('keeps messages queued until the user guides the current root generation', async () => {
  const actions: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/client-state') return Response.json({ namespace: 'guidance-unit', contract_version: 1 });
      if (options?.method === 'POST') {
        actions.push({ url, body: JSON.parse(String(options.body)) });
        return Response.json({ id: 'delivery', status: 'pending' });
      }
      if (url.endsWith('/snapshot')) return Response.json(testSnapshot('c', {
        active_turn_id: 'active', turns: [testTurn({ id: 'active', status: 'running', generation: 3 })],
        queue: { items: [{ id: 'queued', content: '请补充例子', conversation_sequence: 2 }], total: 1, next_after: null },
      }));
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  render(
    <MemoryRouter initialEntries={['/chat/c']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const button = await screen.findByRole('button', { name: '立即引导当前任务' });
  expect(actions).toHaveLength(0);
  await userEvent.click(button);
  expect(actions).toEqual([
    { url: '/api/runs/queued/guide', body: { target_root_id: 'active', target_generation: 3 } },
  ]);
});

function mountQueue(fields: Partial<ThreadSnapshot> = {}) {
  let sequence = 1;
  class TestSource extends EventTarget {
    static latest: TestSource;
    constructor() { super(); TestSource.latest = this; }
    close() {}
  }
  vi.stubGlobal('EventSource', TestSource);
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/client-state') return Response.json({ namespace: crypto.randomUUID(), contract_version: 1 });
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('c', {
      active_turn_id: 'active', turns: [testTurn({ id: 'active', status: 'running' })],
      queue: { items: [
        { id: 'a', content: '队首', conversation_sequence: 2 },
        { id: 'b', content: '次条', conversation_sequence: 3 },
      ], total: 2, next_after: null },
      ...fields,
    }));
    if (url.startsWith('/api/runs/')) return Response.json({});
    return Response.json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter initialEntries={['/chat/c']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  return {
    fetcher,
    push(kind: string, run_id: string, data: unknown) {
      act(() => TestSource.latest.dispatchEvent(new MessageEvent('conversation', {
        data: JSON.stringify({ sequence: ++sequence, kind, run_id, data }),
      })));
    },
  };
}

it('updates queue edit position after an earlier withdrawal and Escape restores the draft', async () => {
  const { push } = mountQueue();
  const user = userEvent.setup();
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '原草稿');
  await user.click(screen.getAllByRole('button', { name: '编辑排队消息' })[1]);
  expect(screen.getByText(/正在编辑第 2 条/)).toBeVisible();
  push('queue_withdrawn', 'a', { turn: { status: 'cancelled', outcome: { kind: 'withdrawn' } } });
  expect(screen.getByText(/正在编辑第 1 条/)).toBeVisible();
  await user.type(input, '未提交的编辑');
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
  expect(screen.getByText(/正在编辑第 1 条/)).toBeVisible();
  await user.keyboard('{Escape}');
  expect(input).toHaveValue('原草稿');
  expect(screen.queryByText(/正在编辑第/)).not.toBeInTheDocument();
});

it.each(['guidance', 'withdrawn'])('restores the original draft when an edited queue item is removed (%s)', async (outcome) => {
  const { push, fetcher } = mountQueue();
  const user = userEvent.setup();
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '原草稿');
  const row = screen.getByText('次条').parentElement!;
  await user.click(within(row).getByRole('button', { name: '编辑排队消息' }));
  await user.type(input, '未提交的编辑');
  if (outcome === 'guidance') {
    await user.click(within(row).getByRole('button', { name: '立即引导当前任务' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/runs/b/guide', expect.objectContaining({ method: 'POST' })));
  } else {
    push('queue_withdrawn', 'b', { turn: { status: 'cancelled', outcome: { kind: outcome } } });
  }
  await waitFor(() => expect(input).toHaveValue('原草稿'));
  expect(screen.queryByText('该消息已开始执行')).not.toBeInTheDocument();
});

it('clears the queue-claim notice when a prompt replaces the composer', async () => {
  const { push } = mountQueue();
  const user = userEvent.setup();
  await user.click((await screen.findAllByRole('button', { name: '编辑排队消息' }))[0]);
  push('turn_started', 'a', { turn: { status: 'running' } });
  expect(screen.getByText('该消息已开始执行')).toBeVisible();
  push('question_opened', 'a', {
    question: { id: 'question', run_id: 'a', revision: 1, request: { question: '需要补充什么？' } },
  });
  expect(screen.getByRole('region', { name: '待确认问题' })).toBeVisible();
  expect(screen.queryByText('该消息已开始执行')).not.toBeInTheDocument();
});

it.each(['withdrawn', 'guidance'])('refreshes domain data when the active run finishes after a queue exit (%s)', async (kind) => {
  const { fetcher, push } = mountQueue();
  const refreshes = () => fetcher.mock.calls.filter(([url]) => url === '/api/sources?conversation_id=c').length;
  await screen.findByText('队首');
  await waitFor(() => expect(refreshes()).toBe(1));
  push('queue_withdrawn', 'a', { turn: { status: 'cancelled', outcome: { kind } } });
  const beforeFinish = refreshes();
  push('turn_finished', 'active', { turn: { status: 'completed' } });
  await waitFor(() => expect(refreshes()).toBe(beforeFinish + 1));
  expect(beforeFinish).toBe(1);
});

it.each([
  ['paused', 'withdrawn'], ['interrupted', 'guidance'],
])('keeps an active run in %s resumable after a queue exit (%s)', async (status, kind) => {
  const { push } = mountQueue();
  await screen.findByText('队首');
  push('queue_withdrawn', 'a', { turn: { kind: 'agent', status: 'cancelled', outcome: { kind } } });
  push(status === 'paused' ? 'turn_paused' : 'turn_interrupted', 'active', { turn: { status } });
  expect(await screen.findByRole('button', { name: '继续任务' })).toBeVisible();
});

it('ignores hidden snapshot turns when choosing the resumable run and refreshing domain data', async () => {
  const { fetcher, push } = mountQueue({
    active_turn_id: null,
    turns: [
      testTurn({ id: 'active', status: 'paused' }),
      testTurn({ id: 'withdrawn', status: 'cancelled', outcome: { kind: 'withdrawn' } }),
      testTurn({ id: 'guided', status: 'cancelled', outcome: { kind: 'guidance' } }),
      testTurn({ id: 'queued', status: 'queued', queued_behind: true }),
    ],
  });
  const refreshes = () => fetcher.mock.calls.filter(([url]) => url === '/api/sources?conversation_id=c').length;
  await screen.findByText('队首');
  await waitFor(() => expect(refreshes()).toBe(1));
  const resume = screen.queryByRole('button', { name: '继续任务' });
  push('turn_finished', 'active', { turn: { status: 'completed' } });
  await waitFor(() => expect(refreshes()).toBe(2));
  expect(resume).not.toBeNull();
});
