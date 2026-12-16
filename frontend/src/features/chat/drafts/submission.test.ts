import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../../shared/api/api';
import { DraftStore, emptyDraft } from './store';
import { dispatchSubmission, reconcileSubmission } from './submission';
import { ComposerSession } from './session';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps draft, sources and newer edits on 429 without releasing uncertain submissions', async()=>{
 for(const cid of [undefined,'chat']){
 const {store,row}=await prepared(cid)
 await store.save(row.scope,{...row.data,content:'后来追加'})
 const http={get:vi.fn(),post:vi.fn().mockRejectedValue(new ApiError('频繁',429,undefined,undefined,undefined,undefined,2))}
 const result=await dispatchSubmission(store,row.scope,true,http)
 expect(result.data).toMatchObject({content:'后来追加',selected:['source']})
 expect(result.pending).toBeNull()
 }
 const {store,row}=await prepared('uncertain')
 await store.updatePending(row.scope,row.pending!.id,{uncertain:true})
 const result=await dispatchSubmission(store,row.scope,true,{get:vi.fn(),post:vi.fn().mockRejectedValue(new ApiError('频繁',429))})
 expect(result.pending).toMatchObject({id:row.pending!.id,uncertain:true})
})

async function prepared(conversationId?: string) {
  const store = new DraftStore(crypto.randomUUID());
  let row = await store.open({ conversationId });
  row = await store.save(row.scope, { ...emptyDraft(), content: '原请求', selected: ['source'] });
  return { store, row: await store.prepare(row.scope, row.revision, 'send') };
}

it('reconciles a lost accepted response without posting again or clearing newer input', async () => {
  const { store, row } = await prepared('chat');
  const http = { get: vi.fn().mockResolvedValue({ state: 'accepted', run_id: 'original-run' }),
    post: vi.fn().mockRejectedValue(new TypeError('response lost')) };
  const uncertain = await dispatchSubmission(store, row.scope, true, http);
  expect(uncertain.pending?.state).toBe('unknown');
  await store.save(row.scope, { ...row.data, content: '之后输入的消息' });
  const receipt = await reconcileSubmission(store, row.scope, http);
  expect(http.post).toHaveBeenCalledTimes(1);
  expect(http.get.mock.calls[0][0]).toContain('submission-receipt');
  expect(receipt.data.content).toBe('之后输入的消息');
  expect(receipt.pending).toBeNull();
  expect(receipt.lastAccepted?.runId).toBe('original-run');
});

it('reconciles durable direct guidance by its original key and protects newer input', async () => {
  const store = new DraftStore(crypto.randomUUID());
  let row = await store.open({ conversationId: 'paused-chat' });
  row = await store.save(row.scope, { ...emptyDraft(), content: ' 补充约束 ', selected: ['source'] });
  row = await store.prepare(row.scope, row.revision, 'guidance', '', undefined, { runId: 'paused-run', generation: 7 });
  const key = row.pending!.body.request_key;
  const http = { get: vi.fn().mockResolvedValue({ state: 'accepted', run_id: 'paused-run' }),
    post: vi.fn().mockRejectedValue(new TypeError('response lost')) };
  await dispatchSubmission(store, row.scope, true, http);
  await store.save(row.scope, { ...row.data, content: '稍后再发送' });
  const completed = await reconcileSubmission(new DraftStore(store.namespace), row.scope, http);
  expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/runs/paused-run/guide-and-resume',
    { message: '补充约束', expected_generation: 7, request_key: key });
  expect(http.get).toHaveBeenCalledExactlyOnceWith('/api/runs/paused-run/guide-and-resume-receipt?request_key=' + key);
  expect(completed.pending).toBeNull();
  expect(completed.data).toMatchObject({ content: '稍后再发送', selected: ['source'] });
});

async function preparedGuidance() {
  const store = new DraftStore(crypto.randomUUID());
  const draft = await store.open({ conversationId: 'paused-chat' });
  const edited = await store.save(draft.scope, { ...emptyDraft(), content: '保留补充约束' });
  const row = await store.prepare(edited.scope, edited.revision, 'guidance', '', undefined,
    { runId: 'paused-run', generation: 7 });
  return { store, row };
}

it('clears guidance uncertainty after a negative receipt so a definite retry conflict returns to editing', async () => {
  const { store, row } = await preparedGuidance();
  const http = {
    get: vi.fn().mockResolvedValue({ state: 'not_accepted' }),
    post: vi.fn().mockRejectedValueOnce(new TypeError('response lost')).mockRejectedValue(new ApiError('暂停代次已变化', 409)),
  };
  expect((await dispatchSubmission(store, row.scope, true, http)).pending).toMatchObject({ state: 'unknown', uncertain: true });

  const checked = await reconcileSubmission(store, row.scope, http);
  expect(checked.pending).toMatchObject({ state: 'not_accepted', uncertain: false });
  expect(http.post).toHaveBeenCalledTimes(1);
  const rejected = await dispatchSubmission(store, row.scope, false, http);
  expect(rejected.pending).toMatchObject({ state: 'rejected', uncertain: false });
  expect(http.post.mock.calls[1][1]).toMatchObject({ request_key: row.pending?.body.request_key, expected_generation: 7 });
  const editable = await store.releasePending(row.scope, row.pending!.id);
  expect(editable.pending).toBeNull();
  expect(editable.data.content).toBe('保留补充约束');
});

it('releases guidance back to editing when the target run receipt returns 404', async () => {
  const { store, row } = await preparedGuidance();
  const http = {
    get: vi.fn().mockRejectedValue(new ApiError('运行不存在', 404)),
    post: vi.fn().mockRejectedValue(new TypeError('response lost')),
  };
  await dispatchSubmission(store, row.scope, true, http);
  const rejected = await reconcileSubmission(new DraftStore(store.namespace), row.scope, http);
  expect(rejected.pending).toMatchObject({
    state: 'rejected', uncertain: false, error: '原暂停任务已不存在或已删除，请返回编辑后重新发送。',
  });
  expect(rejected.deleted).toBe(false);
  const editable = await store.releasePending(row.scope, row.pending!.id);
  expect(editable.pending).toBeNull();
  expect(editable.conversationId).toBe('paused-chat');
  expect(editable.data.content).toBe('保留补充约束');
  expect(http.post).toHaveBeenCalledTimes(1);
});

it('recovers creation identity after reload, and only explicit continuation sends the frozen message', async () => {
  const { store, row } = await prepared();
  const http = {
    get: vi.fn().mockImplementation(async (path: string) => path.includes('creation-receipt')
      ? { state: 'accepted', conversation_id: 'same-created-chat' }
      : path.includes('runtime-settings') ? { revision: 0, permission_mode: 'ask', reasoning_effort: 'default' }
        : { state: 'not_accepted' }),
    post: vi.fn().mockRejectedValueOnce(new TypeError('creation response lost')).mockResolvedValue({ id: 'run' }),
  };
  await dispatchSubmission(store, row.scope, true, http);
  const reopened = await reconcileSubmission(new DraftStore(store.namespace), row.scope, http);
  expect(reopened.conversationId).toBe('same-created-chat');
  expect(reopened.pending?.state).toBe('not_accepted');
  expect(http.post).toHaveBeenCalledTimes(1);
  await store.save(row.scope, { ...row.data, content: '修改后的草稿', knowledgeOnly: true });
  const accepted = await dispatchSubmission(store, row.scope, false, http);
  expect(http.post.mock.calls[1][0]).toBe('/api/conversations/same-created-chat/messages');
  expect(http.post.mock.calls[1][1]).toEqual(row.pending?.body);
  expect(http.post).toHaveBeenCalledTimes(2);
  expect(accepted.data.content).toBe('修改后的草稿');
});

it('does not release uncertain requests on missing receipts or repeat POST during a failed check', async () => {
  const { store, row } = await prepared('chat');
  const http = { get: vi.fn().mockRejectedValue(new TypeError('offline')), post: vi.fn() };
  await reconcileSubmission(store, row.scope, http);
  await dispatchSubmission(store, row.scope, false, http);
  expect(http.post).not.toHaveBeenCalled();
  const pending = (await store.read(row.scope)).pending!;
  expect(pending.uncertain).toBe(true);
  await expect(store.releasePending(row.scope, pending.id)).rejects.toThrow('需继续核对');
});

it('returns a definite initial validation rejection to editing, but keeps uncertainty after an earlier lost response', async () => {
  const { store, row } = await prepared('chat');
  const http = { get: vi.fn().mockResolvedValue({ state: 'not_accepted' }),
    post: vi.fn().mockRejectedValue(new ApiError('材料不可用', 422)) };
  const rejected = await dispatchSubmission(store, row.scope, true, http);
  expect(rejected.pending?.state).toBe('rejected');
  const editable = await store.releasePending(row.scope, rejected.pending!.id);
  expect(editable.data.content).toBe('原请求');
  const next = await store.prepare(row.scope, editable.revision, 'send');
  expect(next.pending?.body.request_key).not.toBe(row.pending?.body.request_key);
  await store.updatePending(row.scope, next.pending!.id, { uncertain: true });
  const unknown = await dispatchSubmission(store, row.scope, false, http);
  expect(unknown.pending?.state).toBe('unknown');
});

it('prevents a delayed old acknowledgement from clearing a later submission', async () => {
  const { store, row } = await prepared('chat');
  await store.complete(row.scope, row.pending!.id, 'first');
  const edited = await store.save(row.scope, { ...row.data, content: '下一次' });
  const next = await store.prepare(row.scope, edited.revision, 'send');
  const late = await store.complete(row.scope, row.pending!.id, 'first');
  expect(late.pending?.id).toBe(next.pending?.id);
  expect(late.data.content).toBe('下一次');
});

it('does not post when the durable pending identity cannot be saved', async () => {
  const namespace = crypto.randomUUID();
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => Response.json(options?.method === 'POST'
    ? { id: 'unexpected-post' } : url === '/api/client-state'
      ? { namespace, contract_version: 1 } : { permission_mode: 'ask', reasoning_effort: 'default', revision: 0 }));
  vi.stubGlobal('fetch', fetcher);
  const session = new ComposerSession('chat');
  await session.start();
  session.edit({ content: '不能丢失的输入' });
  await session.flush();
  vi.spyOn(DraftStore.prototype, 'prepare').mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'));
  await session.submit();
  expect(fetcher.mock.calls.every(([, options]) => !['POST', 'PATCH'].includes(options?.method ?? 'GET'))).toBe(true);
  expect(session.snapshot().data.content).toBe('不能丢失的输入');
  expect(session.snapshot().error).toContain('quota');
  session.stop();
});

it('reconciles a lost settings response without repeating PATCH or sending on reload', async () => {
  const store = new DraftStore(crypto.randomUUID());
  let row = await store.open({});
  row = await store.save(row.scope, { ...emptyDraft(), content: '原内容', permission: 'auto_review' });
  row = await store.prepare(row.scope, row.revision, 'send');
  let settings = { permission_mode: 'ask', reasoning_effort: 'default', revision: 0 };
  const http = {
    get: vi.fn().mockImplementation(async (path: string) => path.includes('runtime-settings') ? settings : { state: 'not_accepted' }),
    post: vi.fn().mockImplementation(async (path: string) => {
      if (path === '/api/conversations') return { id: 'created' };
      if (path.endsWith('/runtime-settings')) {
        settings = { ...settings, permission_mode: 'auto_review', revision: 1 };
        throw new TypeError('settings response lost');
      }
      return { id: 'accepted-run' };
    }),
  };
  const interrupted = await dispatchSubmission(store, row.scope, true, http);
  expect(interrupted.pending).toMatchObject({ stage: 'settings', state: 'unknown' });
  const checked = await reconcileSubmission(new DraftStore(store.namespace), row.scope, http);
  expect(checked.pending).toMatchObject({ needsSettings: false, state: 'not_accepted' });
  expect(http.post).toHaveBeenCalledTimes(2);
  const accepted = await dispatchSubmission(store, row.scope, false, http);
  expect(accepted.lastAccepted?.runId).toBe('accepted-run');
  expect(http.post.mock.calls.map(([path]) => path)).toEqual([
    '/api/conversations', '/api/conversations/created/runtime-settings', '/api/conversations/created/messages',
  ]);
});

it('keeps the last write when a remote refresh finishes after local typing has started', async () => {
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/client-state'
    ? { namespace, contract_version: 1 } : { revision: 0 })));
  const store = new DraftStore(namespace);
  let initial = await store.open({ conversationId: 'chat' });
  initial = await store.save(initial.scope, { ...emptyDraft(), content: '共同起点' });
  const session = new ComposerSession('chat');
  await session.start();
  await store.save(initial.scope, { ...initial.data, content: '远端修改' });
  const refreshing = session.refresh();
  session.edit({ content: '基于共同起点的本地修改' });
  await refreshing;
  await session.flush();
  const kept = await store.read(initial.scope);
  expect(kept.data.content).toBe('基于共同起点的本地修改');
  expect(session.snapshot().data.content).toBe('基于共同起点的本地修改');
  session.stop();
});

it('rejects sending from a stale observed revision while keeping the latest draft', async () => {
  const { store, row } = await prepared('chat');
  const current = await store.complete(row.scope, row.pending!.id, 'done');
  await store.save(row.scope, { ...current.data, content: '另一标签的更新' });
  await expect(store.prepare(row.scope, current.revision, 'send')).rejects.toThrow('草稿已更新');
  expect((await store.read(row.scope)).data.content).toBe('另一标签的更新');
});

it.each([false, true])('freezes the browser mode with the original message body (knowledgeOnly=%s)', async (knowledgeOnly) => {
  const store = new DraftStore(crypto.randomUUID());
  const draft = await store.open({ conversationId: 'chat' });
  const edited = await store.save(draft.scope, {
    ...emptyDraft(), content: '核对动态规程', browserMode: 'attach', knowledgeOnly,
  });
  const prepared = await store.prepare(edited.scope, edited.revision, 'send');
  await store.save(edited.scope, { ...edited.data, browserMode: 'launch' });
  const http = { get: vi.fn(), post: vi.fn().mockResolvedValue({ id: 'run' }) };
  await dispatchSubmission(store, edited.scope, true, http);
  expect(http.post).toHaveBeenCalledWith('/api/conversations/chat/messages', prepared.pending?.body);
  expect(prepared.pending?.body.browser_mode).toBe(knowledgeOnly ? undefined : 'attach');
});
