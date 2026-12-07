import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { testSnapshot, testTurn } from './thread/testSnapshot';
import { useReadVisibleTurns } from './useReadVisibleTurns';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('acknowledges a newly completed visible result without clearing manual unread', async () => {
  const fetch = vi.fn(async () => Response.json({ unread: false }));
  vi.stubGlobal('fetch', fetch);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const refresh = vi.fn();
  const running = testTurn({ id: 'live', status: 'running', conversation_sequence: 1, result_version: 0 });
  const { rerender } = renderHook(({ status, version, unread }) =>
    useReadVisibleTurns(testSnapshot('chat', { turns: [{ ...running, status, result_version: version }] }), unread, undefined, refresh),
  { initialProps: { status: 'running', version: 0, unread: false } });
  rerender({ status: 'completed', version: 1, unread: true });
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledWith('/api/activity/runs/live/read', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ version: 1, preserve_manual_unread: true }),
  }));
  rerender({ status: 'completed', version: 1, unread: true });
  expect(fetch).toHaveBeenCalledOnce();
});

it('immediately acknowledges a newly finished visible turn before activity polling flips runUnread', async () => {
  const fetch = vi.fn(async () => Response.json({ unread: false }));
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const refresh = vi.fn();
  const running = testTurn({ id: 'fast-turn', status: 'running', conversation_sequence: 1, result_version: 0 });
  const { rerender } = renderHook(({ status, version }) =>
    useReadVisibleTurns(testSnapshot('chat-fast', { turns: [{ ...running, status, result_version: version }] }), false, undefined, refresh),
  { initialProps: { status: 'running', version: 0 } });
  rerender({ status: 'completed', version: 2 });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledWith('/api/activity/runs/fast-turn/read', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ version: 2, preserve_manual_unread: true }),
  }));
});
