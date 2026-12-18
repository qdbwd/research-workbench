import { api, ApiError, messageOf } from '../../../shared/api/api';
import { clearComposerDraft, readComposerDraft } from '../composerDraft';
import { dispatchSubmission, reconcileSubmission } from './submission';
import { DraftStore, emptyDraft, sameDraft } from './store';
import type { DraftData, DraftRecord, FollowupAnchor, GuidanceTarget, PendingSubmission } from './store';

type Change = { namespace: string; scope?: string; conversationId?: string; deleted?: boolean; writer?: string };
const eventName = 'knowledgeops:draft-change';
const channelName = 'knowledgeops-composer-v1';
export function broadcastDraftChange(change: Change) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: change }));
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(channelName);
    channel.postMessage(change);
    channel.close();
  }
  try { localStorage.setItem(eventName, JSON.stringify({ ...change, stamp: crypto.randomUUID() })); }
  catch { /* 通知只携带身份；正文及回执的可靠性由 IndexedDB 事务负责。 */ }
}

export async function removeConversationDraft(conversationId: string) {
  clearComposerDraft(conversationId);
  const value = await api<{ namespace: string; contract_version: number }>('/api/client-state');
  if (value.contract_version !== 1) throw new Error('浏览器草稿协议已变化，请刷新页面。');
  try { await new DraftStore(value.namespace).removeConversation(conversationId); }
  finally { broadcastDraftChange({ namespace: value.namespace, conversationId, deleted: true }); }
}

export type ComposerState = {
  data: DraftData; record: DraftRecord | null; ready: boolean; saving: number; busy: boolean;
  persisted: boolean; error: string; initializationFailed?: boolean;
  completed: { id: string; conversationId: string; intent: PendingSubmission['intent']; followup?: FollowupAnchor } | null;
};

/** 每个页面独立编辑缓冲，并发正文按最后一次写入保存。网络期间仍可立即保存后续输入。 */
export class ComposerSession {
  private state: ComposerState = { data: emptyDraft(), record: null, ready: false, saving: 0,
    busy: false, persisted: false, error: '', completed: null };
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private store: DraftStore | null = null;
  private writer = crypto.randomUUID();
  private generation = 0;
  private uploads = new AbortController();
  private editEpoch = 0;
  private detach = () => {};
  constructor(private conversationId?: string, private newId?: string, private projectId?: string) {
    if (newId === 'new') this.newId = crypto.randomUUID();
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private publish(patch: Partial<ComposerState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const work = this.queue.then(action);
    this.queue = work.catch(() => {});
    return work;
  }
  private apply(record: DraftRecord, preserveEditor = false) {
    this.publish({ record,
      data: record.deleted ? emptyDraft() : preserveEditor ? this.state.data : record.data,
      persisted: !preserveEditor || this.state.persisted });
  }
  private notify() {
    if (this.store && this.state.record) broadcastDraftChange({ namespace: this.store.namespace,
      scope: this.state.record.scope, conversationId: this.state.record.conversationId, writer: this.writer });
  }
  start = async () => {
    const generation = ++this.generation;
    this.uploads.abort(); this.uploads=new AbortController();
    this.detach();
    this.publish({ ready: false, error: '', initializationFailed: false });
    try {
      const client = await api<{ namespace: string; contract_version: number }>('/api/client-state');
      if (client.contract_version !== 1) throw new Error('浏览器草稿协议不兼容，请刷新应用。');
      const store = new DraftStore(client.namespace);
      const record = await store.open({ conversationId: this.conversationId, newId: this.newId,
        projectId: this.projectId, legacy: readComposerDraft(this.conversationId) });
      if (generation !== this.generation) return;
      this.store = store;
      if (this.conversationId) clearComposerDraft(this.conversationId);
      const preserve = this.editEpoch > 0 && !this.state.persisted;
      this.apply(record, preserve);
      this.publish({ ready: true, persisted: !preserve });
      if (preserve) {
        const saved = await store.save(record.scope, this.state.data);
        if (generation !== this.generation) return;
        this.apply(saved, true);
        this.publish({ persisted: true });
      }
      const onChange = (change: Change) => {
        if (change.namespace !== store.namespace || change.writer === this.writer) return;
        if (change.scope !== this.state.record?.scope && (!change.conversationId || change.conversationId !== this.state.record?.conversationId)) return;
        if (change.deleted) {
          this.publish({ data: emptyDraft(), record: this.state.record ? { ...this.state.record,
            deleted: true, pending: null, data: emptyDraft() } : null });
          if (change.conversationId) void store.removeConversation(change.conversationId)
            .then(() => this.refresh()).catch(() => {});
          return;
        }
        void this.refresh();
      };
      const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(channelName);
      if (channel) channel.onmessage = (event: MessageEvent<Change>) => onChange(event.data);
      const local = (event: Event) => onChange((event as CustomEvent<Change>).detail);
      const storage = (event: StorageEvent) => {
        if (event.key !== eventName || !event.newValue) return;
        try { onChange(JSON.parse(event.newValue) as Change); } catch { /* 无效通知不读取或提交正文。 */ }
      };
      const focus = () => { void this.refresh(true); };
      window.addEventListener(eventName, local);
      window.addEventListener('storage', storage);
      window.addEventListener('focus', focus);
      window.addEventListener('online', focus);
      this.detach = () => {
        channel?.close();
        window.removeEventListener(eventName, local); window.removeEventListener('storage', storage);
        window.removeEventListener('focus', focus); window.removeEventListener('online', focus);
      };
      if (record.pending) await this.check();
    } catch (failure) {
      if (generation === this.generation)
        this.publish({ ready: true, error: messageOf(failure), initializationFailed: !this.state.record });
    }
  };
  stop = () => { this.uploads.abort(); this.generation += 1; this.detach(); };

  setProject = (id: string | null) => this.serial(async () => {
    if (!this.store || !this.state.record) throw new Error('浏览器草稿尚未就绪。');
    const record = await this.store.setProject(this.state.record.scope, id);
    this.apply(record, !this.state.persisted);
    this.notify();
  });

  edit = (patch: Partial<DraftData>) => {
    const data = { ...this.state.data, ...patch };
    if (data.knowledgeOnly) data.deepSearch = false;
    if (!data.deepSearch) data.deepSearchKey = undefined;
    else if (patch.deepSearch) data.deepSearchKey = crypto.randomUUID();
    const epoch = ++this.editEpoch;
    this.publish({ data, saving: this.state.saving + 1, persisted: false });
    void this.serial(async () => {
      if (!this.store || !this.state.record) throw new Error('浏览器存储尚未就绪。');
      const record = await this.store.save(this.state.record.scope, data);
      const done = this.editEpoch === epoch;
      const consumed = record.consumedSearchKey && record.consumedSearchKey === this.state.data.deepSearchKey;
      // 单次写入完成合并为一次状态发布，避免连续键入时多次重渲染整个聊天页。
      this.publish({
        record,
        data: record.deleted ? emptyDraft() : consumed ? { ...this.state.data, deepSearch: false, deepSearchKey: undefined } : this.state.data,
        persisted: done ? true : this.state.persisted,
        saving: Math.max(0, this.state.saving - 1),
      });
      this.notify();
    }).catch(() => {
      this.publish({ persisted: false, saving: Math.max(0, this.state.saving - 1) });
    });
  };

  hydratePreferences = (patch: Partial<DraftData>) => {
    const { record, data } = this.state;
    if (!this.store || !record || record.revision || record.pending || record.deleted || this.state.saving) return;
    const epoch = this.editEpoch;
    const next = { ...data, ...patch };
    if (sameDraft(data, next)) return;
    void this.serial(async () => {
      if (this.editEpoch !== epoch || !this.store) return;
      const hydrated = await this.store.save(record.scope, next, true);
      this.apply(hydrated, this.editEpoch !== epoch);
      this.notify();
    }).catch(() => {});
  };

  refresh = async (checkServer = false) => {
    try {
      await this.serial(async () => {
        if (!this.store || !this.state.record) return;
        const record = await this.store.read(this.state.record.scope);
        this.apply(record, !this.state.persisted);
      });
      if (checkServer && this.store && this.state.record?.conversationId && !this.state.record.deleted) {
        const client = await api<{ namespace: string }>('/api/client-state');
        if (client.namespace !== this.store.namespace) {
          this.store = null;
          this.publish({ error: '应用数据身份已变化，请重新打开页面。' });
          return;
        }
        try { await api(`/api/conversations/${this.state.record.conversationId}/runtime-settings`); }
        catch (failure) {
          if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
          await this.store.removeConversation(this.state.record.conversationId);
          this.apply(await this.store.read(this.state.record.scope));
          this.notify();
        }
      }
      if (checkServer && this.state.record?.pending) await this.check();
    } catch (failure) { this.publish({ error: messageOf(failure) }); }
  };

  private async finish(record: DraftRecord, before: DraftRecord, epoch: number) {
    await this.serial(async () => {
      if (!this.store) return;
      const latest = await this.store.read(record.scope);
      if (latest.consumedSearchKey && latest.consumedSearchKey === this.state.data.deepSearchKey) {
        this.publish({ data: { ...this.state.data, deepSearch: false, deepSearchKey: undefined } });
      }
      this.apply(latest, this.editEpoch !== epoch && !sameDraft(this.state.data, latest.data));
      if (!latest.pending && latest.lastAccepted && before.pending && latest.lastAccepted.id === before.pending.id && latest.conversationId) {
        this.publish({ completed: { id: latest.lastAccepted.id, conversationId: latest.conversationId,
          intent: latest.lastAccepted.intent, followup: latest.lastAccepted.followup }, error: '' });
      }
      this.notify();
    });
  }

  submit = async (intent: PendingSubmission['intent'] = 'send', context = '', followup?: FollowupAnchor,
    guidance?: GuidanceTarget, expectedRuntimeRevision?: number) => {
    if (this.state.busy) return;
    this.publish({ busy: true, error: '' });
    const epoch = this.editEpoch;
    try {
      const prepared = await this.serial(async () => {
        if (!this.store || !this.state.record) throw new Error('请先保存草稿，再提交。');
        if (!this.state.persisted) {
          const saved = await this.store.save(this.state.record.scope, this.state.data);
          this.apply(saved, true);
          this.publish({ persisted: true });
        }
        const value = await this.store.prepare(
          this.state.record.scope, this.state.record.revision, intent, context, followup, guidance, expectedRuntimeRevision,
        );
        this.apply(value, true);
        this.notify();
        return value;
      });
      // 身份和参数已提交 IndexedDB；接下来即使页面卸载，仍可以只读核对。
      const result = await dispatchSubmission(this.store!, prepared.scope, true, undefined, this.uploads.signal);
      await this.finish(result, prepared, epoch);
    } catch (failure) { this.publish({ error: messageOf(failure) }); }
    finally { this.publish({ busy: false }); }
  };

  private recover = async (retry: boolean) => {
    if (this.state.busy || !this.store || !this.state.record?.pending) return;
    this.publish({ busy: true, error: '' });
    const epoch = this.editEpoch;
    const before = this.state.record;
    try {
      const result = retry ? await dispatchSubmission(this.store, before.scope, false, undefined, this.uploads.signal)
        : await reconcileSubmission(this.store, before.scope);
      await this.finish(result, before, epoch);
    } catch (failure) { this.publish({ error: messageOf(failure) }); }
    finally { this.publish({ busy: false }); }
  };
  check = () => this.recover(false);
  retry = () => this.recover(true);

  flush = async () => {
    await this.queue;
    if (!this.store || !this.state.record || !this.state.persisted) throw new Error('草稿尚未保存，请先重试保存。');
    if (this.state.record.deleted) throw new Error('会话已删除。');
  };

  clearError = () => this.publish({ error: '' });

  releasePending = async () => {
    const { record, busy } = this.state;
    const store = this.store;
    if (busy || !store || !record?.pending) return;
    const pendingId = record.pending.id;
    this.publish({ busy: true, error: '' });
    try {
      await this.serial(async () => {
        this.apply(await store.releasePending(record.scope, pendingId), true);
        this.notify();
      });
    } catch (failure) { this.publish({ error: messageOf(failure) }); }
    finally { this.publish({ busy: false }); }
  };
}
