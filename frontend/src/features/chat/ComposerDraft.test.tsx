import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { StrictMode, useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useComposerDraft } from './useComposerDraft';
import { ComposerRecovery } from './ComposerRecovery';
import type { ComposerSession, ComposerState } from './drafts/session';
import { emptyDraft } from './drafts/store';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Editor({ id, conversationId, changed }: { id?: string; conversationId?: string; changed: (session: ComposerSession) => void }) {
  const { session, state } = useComposerDraft(conversationId, id);
  useEffect(() => changed(session), [session, changed]);
  return <><p>{state.ready ? 'ready' : 'loading'}</p><textarea aria-label="draft" value={state.data.content}
    onChange={(event) => session.edit({ content: event.target.value })} />
    <ComposerRecovery state={state} session={session} />
    <button disabled={!state.record || !!state.record.pending || !state.data.content || state.busy}
      onClick={() => void session.submit('send')}>发送</button></>;
}

it('keeps the same editor when its allocated draft identity is written to the URL', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ namespace: crypto.randomUUID(), contract_version: 1 })));
  let editor!: ComposerSession;
  const changed = (session: ComposerSession) => { editor = session; };
  const result = render(<StrictMode><Editor changed={changed} /></StrictMode>);
  await screen.findByText('ready');
  const original = editor;
  const id = original.snapshot().record!.scope.slice(4);
  // 模拟身份归一化与第一笔输入同时发生，旧实现会换掉 session。
  act(() => {
    original.edit({ content: '地址变化期间的输入' });
    result.rerender(<StrictMode><Editor id={id} changed={changed} /></StrictMode>);
  });
  expect(editor).toBe(original);
  await waitFor(() => expect(editor.snapshot().persisted).toBe(true));
  expect(screen.getByRole('textbox')).toHaveValue('地址变化期间的输入');
});

it('keeps ordinary drafts and pending local saves out of the visible composer', () => {
  const state: ComposerState = {
    data: { ...emptyDraft(), content: '正在输入的文字' },
    record: null, ready: true, saving: 1, busy: false, persisted: false, error: '', completed: null,
  };
  const session = {} as ComposerSession;
  const { rerender } = render(<ComposerRecovery state={state} session={session} />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  rerender(<ComposerRecovery state={{ ...state, saving: 0, persisted: true }} session={session} />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('closes a composer error when there is no pending submission', async () => {
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', async () => Response.json({ namespace, contract_version: 1 }));
  let session!: ComposerSession;
  render(<Editor conversationId="chat" changed={(value) => { session = value; }} />);
  await screen.findByText('ready');
  await act(() => session.submit('send'));
  expect(screen.getByText('请先填写消息。')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('uses page memory when IndexedDB is unavailable, including draft reopen', async () => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', undefined);
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', async () => Response.json({ namespace, contract_version: 1 }));
  const { ComposerSession } = await import('./drafts/session');
  const first = new ComposerSession('storage-failure');
  await first.start();
  first.edit({ content: '保存在本页' });
  await first.flush();
  first.stop();
  const second = new ComposerSession('storage-failure');
  await second.start();
  expect(second.snapshot().data.content).toBe('保存在本页');
  expect(second.snapshot().error).toBe('');
  second.stop();
});

it.each(['not_accepted', 'rejected'] as const)('releases %s on close so the draft can be sent again', async (state) => {
  const namespace = crypto.randomUUID();
  let posts = 0;
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/client-state') return Response.json({ namespace, contract_version: 1 });
    if (options?.method !== 'POST') return Response.json({ state: 'not_accepted' });
    posts += 1;
    if (posts === 1) return Response.json({ detail: '发送失败' }, { status: state === 'rejected' ? 422 : 503 });
    return Response.json({ id: 'new-run' });
  });
  let session!: ComposerSession;
  render(<Editor conversationId="chat" changed={(value) => { session = value; }} />);
  await screen.findByText('ready');
  await act(async () => { session.edit({ content: '保留待发送内容' }); await session.flush(); });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => {
    expect(session.snapshot().busy).toBe(false);
    expect(session.snapshot().record?.pending?.state).toBe(state === 'rejected' ? 'rejected' : 'unknown');
  });
  if (state === 'not_accepted') await act(() => session.check());
  expect(session.snapshot().record?.pending?.state).toBe(state);
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
  expect(screen.getByRole('textbox')).toHaveValue('保留待发送内容');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(session.snapshot().completed?.id).toBeTruthy());
  expect(posts).toBe(2);
});

it('keeps receipt recovery available while submission acceptance is unknown', async () => {
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', async (url: string) => url === '/api/client-state'
    ? Response.json({ namespace, contract_version: 1 })
    : Response.json({ detail: '连接断开' }, { status: 503 }));
  let session!: ComposerSession;
  render(<Editor conversationId="chat" changed={(value) => { session = value; }} />);
  await screen.findByText('ready');
  await act(async () => { session.edit({ content: '核对原请求' }); await session.flush(); });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(session.snapshot().record?.pending).toMatchObject({ state: 'unknown', uncertain: true }));
  expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重试' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
});

it('offers recovery after client-state initialization fails and preserves input entered before retry', async () => {
  const namespace = crypto.randomUUID();
  let attempts = 0;
  vi.stubGlobal('fetch', async () => ++attempts === 1
    ? Response.json({ detail: '数据身份暂不可用' }, { status: 503 })
    : Response.json({ namespace, contract_version: 1 }));
  let session!: ComposerSession;
  render(<Editor changed={(value) => { session = value; }} />);
  await screen.findByText('数据身份暂不可用');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '重试前的输入' } });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(session.snapshot().persisted).toBe(true));
  expect(screen.getByRole('textbox')).toHaveValue('重试前的输入');
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('falls back to memory when an open IndexedDB transaction becomes inactive', async () => {
  const { IDBObjectStore } = await import('fake-indexeddb');
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', async () => Response.json({ namespace, contract_version: 1 }));
  let session!: ComposerSession;
  render(<Editor conversationId="chat" changed={(value) => { session = value; }} />);
  await screen.findByText('ready');
  const write = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
    throw new DOMException('transaction inactive', 'TransactionInactiveError');
  });
  try {
    await act(async () => { session.edit({ content: '保存到内存的变更' }); await session.flush(); });
    expect(write).toHaveBeenCalled();
    expect(session.snapshot().record?.data.content).toBe('保存到内存的变更');
  } finally { write.mockRestore(); }
});
