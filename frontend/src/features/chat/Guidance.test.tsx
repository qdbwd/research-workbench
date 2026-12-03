import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChatPage } from './ChatPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('submits the text and exact paused generation, even with another queued run', async () => {
  const actions: { url: string; body: Record<string, unknown> }[] = [];
  const paused = { id: 'paused', conversation_id: 'pause-chat', status: 'paused', generation: 4,
    kind: 'agent', parent_id: null, task: '原任务', outcome: {} };
  const queued = { ...paused, id: 'queued', status: 'queued', generation: 1, task: '其他排队任务' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/client-state') return Response.json({ namespace: 'guide-resume-unit', contract_version: 1 });
    if (url.includes('/runtime-settings')) return Response.json({ revision: 0, permission_mode: 'ask', reasoning_effort: 'default' });
    if (options?.method === 'POST') {
      actions.push({ url, body: JSON.parse(String(options.body)) });
      return Response.json({ run_id: 'paused', generation: 5, status: 'queued' });
    }
    if (url.includes('/runs/page')) return Response.json({ items: url.includes('status=paused') ? [paused]
      : url.includes('&status=') ? [] : [queued, paused], next_cursor: null });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  }));
  render(<MemoryRouter initialEntries={['/chat/pause-chat']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  expect(await screen.findByText('任务已暂停')).toBeVisible();
  const user = userEvent.setup();
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '缩小结论范围{Enter}');
  await waitFor(() => expect(actions).toEqual([{
    url: '/api/runs/paused/guide-and-resume',
    body: { request_key: expect.any(String), expected_generation: 4, message: '缩小结论范围' },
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
      if (url.includes('/guidance')) return Response.json([]);
      if (url.includes('/runs/page'))
        return Response.json({
          items: [
            {
              id: url.includes('status=running') ? 'active' : 'queued',
              status: url.includes('status=running') ? 'running' : 'queued',
              task: '请补充例子',
              kind: 'agent',
              generation: 3,
              parent_id: null,
              outcome: {},
              tool_calls: 0,
            },
          ],
          next_cursor: null,
        });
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
