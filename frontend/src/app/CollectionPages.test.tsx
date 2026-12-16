import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RunsPage } from '../features/runs/RunsPage';
import { ChatPage } from '../features/chat/ChatPage';
import { testSnapshot, testTurn } from '../features/chat/thread/testSnapshot';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the sidebar navigation without a global usage guide drawer', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url === '/api/auth/session' ? {auth_enabled:false, authenticated:true,username:null,session_expires_at:null} : url === '/api/client-state'
    ? { namespace: 'sidebar-test', contract_version: 1 } : url.includes('/page') ? { items: [], next_cursor: null } : [])));
  const { default: App } = await import('./App');
  const view = render(<App />);
  expect(await screen.findByRole('link', { name: '研发工作台' })).toBeVisible();
  expect(screen.queryByRole('button', { name: '使用指南' })).not.toBeInTheDocument();
  view.unmount();
});

it.each(['queued', 'waiting_children'])('observes %s work finish over one session stream', async (initialStatus) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const reads: string[] = [];
  class TestStream extends EventTarget {
    static stream: TestStream;
    constructor(readonly url: string) { super(); TestStream.stream = this; }
    close() {}
    push(sequence: number, kind: string, data: unknown) {
      this.dispatchEvent(new MessageEvent('conversation', { data: JSON.stringify({ sequence, kind, run_id: 'root', data }) }));
    }
  }
  vi.stubGlobal('EventSource', TestStream);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    reads.push(url);
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('conversation', {
      turns: [testTurn({ id: 'root', status: initialStatus })],
      waiting_turn_ids: initialStatus === 'waiting_children' ? ['root'] : [],
    }));
    if (url === '/api/client-state') return Response.json({ namespace: 'collection-' + initialStatus, contract_version: 1 });
    return Response.json([]);
  }));
  render(<MemoryRouter initialEntries={['/chat/conversation']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  await waitFor(() => expect(TestStream.stream?.url).toBe('/api/conversations/conversation/events?after=1'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
    TestStream.stream.push(2, 'turn_started', { turn: { status: 'running' } });
  });
  expect(screen.getByRole('button', { name: '停止当前任务' })).toBeVisible();
  expect(reads.filter((url) => /\/snapshot|\/runs\/page|\/messages\/page|\/execution|\/runtime-settings/.test(url)))
    .toEqual(['/api/conversations/conversation/snapshot']);
  await act(async () => {
    TestStream.stream.push(3, 'item_completed', { item: { id: 'answer', kind: 'assistant_text', content: '后台任务已处理完成' } });
    TestStream.stream.push(4, 'turn_finished', { turn: { status: 'completed' } });
  });
  expect(await screen.findByText('后台任务已处理完成')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '停止当前任务' })).not.toBeInTheDocument();
});

it('loads older runs with a cursor and retains already displayed entries', async () => {
  const seen: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      seen.push(url);
      if (url.startsWith('/api/asset-deletions')) return Response.json([]);
      const old = url.includes('cursor=older');
      return Response.json({
        items: [
          {
            id: old ? 'old' : 'new',
            task: old ? '旧任务' : '新任务',
            status: 'completed',
            created_at: '2026-01-01T00:00:00Z',
            kind: 'agent',
            parent_id: null,
            href: `/runs/${old ? 'old' : 'new'}`, answer: '', children: [], child_count: 0,
            unread: false, attention: false, attention_reasons: [], result_version: 1,
          },
        ],
        next_cursor: old ? null : 'older',
      });
    }),
  );
  render(
    <MemoryRouter>
      <RunsPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText('新任务')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '加载更多运行' }));
  expect(await screen.findByText('旧任务')).toBeInTheDocument();
  expect(screen.getByText('新任务')).toBeInTheDocument();
  expect(seen.some((url) => url.includes('cursor=older'))).toBe(true);
});

it('selects the running root independently of newer queued work', async () => {
  const streams: string[] = [];
  vi.stubGlobal('EventSource', class {
    constructor(url: string) { streams.push(url); }
    addEventListener() {}
    close() {}
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('conversation', {
      turns: [testTurn({ id: 'root-active', status: 'running' })],
      active_turn_id: 'root-active',
      queue: { items: [{ id: 'root-queued', content: '等待执行', conversation_sequence: 2 }], total: 1, next_after: null },
    }));
    if (url === '/api/client-state') return Response.json({ namespace: 'collection-queue', contract_version: 1 });
    return Response.json([]);
  }));
  render(<MemoryRouter initialEntries={['/chat/conversation']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  expect(await screen.findByRole('button', { name: '停止当前任务' })).toBeVisible();
  expect(screen.getByRole('region', { name: '待排队消息' })).toHaveTextContent('等待执行');
  expect(streams).toEqual(['/api/conversations/conversation/events?after=1']);
});
