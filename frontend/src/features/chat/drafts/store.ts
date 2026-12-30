import { storeImageBytes, forgetImageBytes } from '../images/imageBytes';
import type { DraftImage } from '../images/attachments';
import { focusKeys, type SearchFocus } from '../../../shared/types/search';
import type { BrowserMode } from '../../tools/browserSettings';
import type { RagScope } from '../../tools/retrieval/types';

/** 浏览器草稿的事务边界。正文版本与请求回执分别维护，任何网络请求都在事务之外。 */
export type DraftData = {
  attachments?: DraftImage[];
  content: string;
  selected: string[];
  mode: 'ask' | 'preview' | 'direct';
  knowledgeOnly: boolean;
  knowledgeMode?: true;
  delegation: boolean;
  reasoning: string;
  permission: string;
  researchMode?: true;
  researchPlanMode?: 'plan' | 'skip';
  deepSearch?: boolean;
  // 每次手动开启生成新标记，迟到的发送回执只能消费它自己那一次。
  deepSearchKey?: string;
  searchFocus?: SearchFocus;
  browserMode?: BrowserMode;
  ragScope?: RagScope;
  collectionIds?: string[];
  staleCollectionIds?: string[];
};

export const emptyDraft = (): DraftData => ({ content: '', selected: [], mode: 'ask', knowledgeOnly: false,
  delegation: true, reasoning: 'default', permission: 'ask' });

export type MessageBody = {
  attachment_ids?: string[];
  content: string; source_ids: string[]; publication_mode: DraftData['mode']; knowledge_only: boolean;
  delegation: boolean; reasoning_effort: string; request_key: string; browser_mode?: BrowserMode;
  rag_scope?: RagScope; collection_ids?: string[];
  deep_search?: boolean;
  search_focus?: SearchFocus;
  knowledge_mode?: true;
  replace_paused_run_id?: string; replace_paused_generation?: number;
};
export type FollowupAnchor = { nodeId: string; revisionId: string | null };
export type GuidanceTarget = { runId: string; generation: number; direct?: true; resume?: boolean };

export type PendingSubmission = {
  id: string;
  intent: 'send' | 'materials' | 'research' | 'guidance';
  revision: number;
  data: DraftData;
  creation: { title: string; request_key: string; project_id?: string };
  body: MessageBody;
  followup?: FollowupAnchor;
  guidance?: GuidanceTarget;
  expectedRuntimeRevision?: number;
  needsSettings: boolean;
  stage: 'creation' | 'settings' | 'message';
  state: 'unknown' | 'not_accepted' | 'rejected';
  uncertain: boolean;
  error: string;
};
export function canReleasePending(pending: PendingSubmission) {
  return pending.state === 'not_accepted' || (pending.state === 'rejected' && !pending.uncertain);
}
export type DraftRecord = {
  key: string; namespace: string; kind: 'draft'; scope: string; conversationId?: string; projectId?: string;
  revision: number; change: number; data: DraftData;
  pending: PendingSubmission | null;
  consumedSearchKey?: string;
  lastAccepted?: { id: string; runId?: string; intent: PendingSubmission['intent']; followup?: FollowupAnchor };
  deleted: boolean; updatedAt: number;
};
type Pointer = { key: string; namespace: string; kind: 'pointer'; scope: string };
type Row = DraftRecord | Pointer;
export type DraftAddress = { conversationId?: string; newId?: string; projectId?: string; legacy?: Partial<DraftData> };
export const sameDraft = (a: DraftData, b: DraftData) => JSON.stringify(a) === JSON.stringify(b);

/** 旧 sessionStorage 是迁入素材，不可信字段不能变成执行选项。 */
export function normalizeDraft(raw: unknown): DraftData {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const result = emptyDraft();
  if (typeof value.content === 'string') result.content = value.content;
  if (Array.isArray(value.selected)) result.selected = value.selected.filter((id): id is string => typeof id === 'string');
  if (['ask', 'preview', 'direct'].includes(String(value.mode))) result.mode = value.mode as DraftData['mode'];
  for (const field of ['knowledgeOnly', 'delegation'] as const)
    if (typeof value[field] === 'boolean') result[field] = value[field];
  if (typeof value.reasoning === 'string' && value.reasoning.length <= 40) result.reasoning = value.reasoning;
  if (['ask', 'auto_review'].includes(String(value.permission))) result.permission = value.permission as string;
  if (!result.knowledgeOnly && (value.browserMode === 'attach' || value.browserMode === 'launch')) result.browserMode = value.browserMode;
  if (focusKeys.includes(value.searchFocus as SearchFocus)) result.searchFocus = value.searchFocus as SearchFocus;
  if (value.researchPlanMode === 'plan' || value.researchPlanMode === 'skip') result.researchPlanMode = value.researchPlanMode;
  if (value.researchMode === true) result.researchMode = true;
  if (value.knowledgeMode === true) result.knowledgeMode = true;
  if (Array.isArray(value.staleCollectionIds)) {
    const stale = value.staleCollectionIds.filter((id): id is string => typeof id === 'string').slice(0, 10);
    if (stale.length) result.staleCollectionIds = stale;
  }
  const ids = Array.isArray(value.collectionIds) ? [...new Set(value.collectionIds.filter(
    (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 36,
  ))].slice(0, 10) : [];
  if (value.ragScope === 'all') result.ragScope = 'all';
  if (value.ragScope === 'collections' && ids.length) {
    result.ragScope = 'collections';
    result.collectionIds = ids;
  }
  return result;
}

const migrated = new WeakMap<ArrayBuffer, Promise<void>>();
function hasEmbedded(data?: DraftData) {
  return data?.attachments?.some(image => image.file && typeof image.file !== 'string');
}
async function lightweight(data: DraftData): Promise<DraftData> {
  if (!hasEmbedded(data)) return data;
  const attachments = await Promise.all(data.attachments!.map(async image => {
    if (!image.file || typeof image.file === 'string') return image;
    let writing = migrated.get(image.file);
    if (!writing) {
      const bytes = image.file;
      writing = storeImageBytes(image.id, bytes).catch(error => { migrated.delete(bytes); throw error; });
      migrated.set(bytes, writing);
    }
    await writing;
    return {...image, file: image.id};
  }));
  return {...data, attachments};
}
function mediaKeys(row: DraftRecord) {
  return new Set([...(row.data.attachments ?? []), ...(row.pending?.data.attachments ?? [])]
    .flatMap(image => typeof image.file === 'string' ? [image.file] : []));
}
function request<T>(value: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => { value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error); });
}
let database: Promise<IDBDatabase> | undefined;
function connect() {
  if (!database) database = new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open('knowledgeops-composer-v1', 1);
    opening.onupgradeneeded = () => {
      const rows = opening.result.createObjectStore('rows', { keyPath: 'key' });
      rows.createIndex('namespace', 'namespace');
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => reject(new Error('浏览器草稿存储升级被其他页面阻塞，请关闭旧页面后重试。'));
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
  }).catch((error) => { database = undefined; throw error; });
  return database;
}

type DraftRows = {
  get: (key: string) => Promise<Row | undefined>;
  put: (row: Row) => void;
  all: (namespace: string) => Promise<Row[]>;
};
const memory = new Map<string, Row>();
let memoryOnly = false;
let memoryQueue: Promise<unknown> = Promise.resolve();

function memoryTransaction<T>(action: (rows: DraftRows) => Promise<T>) {
  const work = memoryQueue.then(async () => {
    const changes = new Map<string, Row>();
    const result = await action({
      get: async (key) => structuredClone(changes.get(key) ?? memory.get(key)),
      put: (row) => { changes.set(row.key, structuredClone(row)); },
      all: async (namespace) => structuredClone([...new Map([...memory, ...changes]).values()].filter((row) => row.namespace === namespace)),
    });
    for (const [key, row] of changes) memory.set(key, row);
    return result;
  });
  memoryQueue = work.catch(() => {});
  return work;
}

async function transaction<T>(mode: IDBTransactionMode, action: (rows: DraftRows) => Promise<T>): Promise<T> {
  if (memoryOnly) return memoryTransaction(action);
  let tx: IDBTransaction;
  try {
    tx = (await connect()).transaction('rows', mode);
  } catch {
    memoryOnly = true;
    return memoryTransaction(action);
  }
  const changes = new Map<string, Row>();
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('草稿保存事务已中止。'));
    tx.onerror = () => reject(tx.error);
  });
  void done.catch(() => {});
  try {
    const rows = tx.objectStore('rows');
    const result = await action({
      get: async (key) => {
        const row: Row | undefined = await request(rows.get(key));
        if (row && !changes.has(key)) memory.set(key, structuredClone(row));
        return row;
      },
      put: (row) => { rows.put(row); changes.set(row.key, structuredClone(row)); },
      all: async (namespace) => request(rows.index('namespace').getAll(namespace)),
    });
    await done;
    for (const [key, row] of changes) memory.set(key, row);
    return result;
  } catch (error) {
    const storageError = tx.error || (error instanceof DOMException && [
      'QuotaExceededError', 'UnknownError', 'InvalidStateError', 'AbortError',
      'SecurityError', 'NotAllowedError', 'TransactionInactiveError',
    ].includes(error.name));
    try { tx.abort(); } catch { /* 原事务可能已经结束。 */ }
    await done.catch(() => {});
    if (!storageError) throw error;
    memoryOnly = true;
    return memoryTransaction(action);
  }
}

export class DraftStore {
  constructor(public readonly namespace: string) {
    if (!namespace) throw new Error('未取得当前应用的数据身份。');
  }
  private key(scope: string) { return JSON.stringify([this.namespace, 'draft', scope]); }
  private pointer(name: string) { return JSON.stringify([this.namespace, 'pointer', name]); }
  private async load(rows: DraftRows, scope: string): Promise<DraftRecord> {
    const row: Row | undefined = await rows.get(this.key(scope));
    if (!row || row.kind !== 'draft') throw new Error('草稿已不存在，请重新打开页面。');
    return row;
  }
  private writable(row: DraftRecord) {
    if (row.deleted) throw new Error('会话已删除，不能恢复旧草稿或提交。');
  }
  private put(rows: DraftRows, row: DraftRecord) {
    row.change += 1;
    row.updatedAt = Date.now();
    rows.put(row);
    return row;
  }

  async open(address: DraftAddress): Promise<DraftRecord> {
    const initial = await transaction('readwrite', async (rows) => {
      const name = address.conversationId ? `conversation:${address.conversationId}` : 'current-new';
      const pointer: Row | undefined = await rows.get(this.pointer(name));
      let scope = address.conversationId ? `conversation:${address.conversationId}`
        : address.newId ? `new:${address.newId}` : pointer?.scope;
      if (address.conversationId && pointer) scope = pointer.scope;
      if (!scope) scope = `new:${crypto.randomUUID()}`;
      let existing: Row | undefined = await rows.get(this.key(scope));
      // 普通首页恢复未绑定的新草稿；明确打开旧 URL 则仍找到其创建回执。
      if (!address.conversationId && !address.newId && existing?.kind === 'draft' && (existing.conversationId || existing.deleted)) {
        scope = `new:${crypto.randomUUID()}`;
        existing = undefined;
      }
      if (existing?.kind === 'draft') return existing;
      const row: DraftRecord = { key: this.key(scope), namespace: this.namespace, kind: 'draft', scope,
        conversationId: address.conversationId, projectId: address.projectId,
        revision: 0, change: 0, data: normalizeDraft(address.legacy),
        pending: null, deleted: false, updatedAt: Date.now() };
      rows.put({ key: this.pointer(name), namespace: this.namespace, kind: 'pointer', scope } satisfies Pointer);
      rows.put(row);
      return row;
    });
    // Upgrade legacy embedded bytes once, preserving revision, identity and concurrent edits.
    let record = initial;
    while (hasEmbedded(record.data) || hasEmbedded(record.pending?.data)) {
      const data = await lightweight(record.data);
      const pendingData = record.pending ? await lightweight(record.pending.data) : undefined;
      const previous = record;
      record = await transaction('readwrite', async rows => {
        const latest = await this.load(rows, previous.scope);
        if (latest.change !== previous.change) return latest;
        latest.data = data;
        if (latest.pending && pendingData) latest.pending.data = pendingData;
        return this.put(rows, latest);
      });
    }
    return record;
  }

  read(scope: string) { return transaction('readonly', (rows) => this.load(rows, scope)); }

  setProject(scope: string, projectId: string | null) {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      // 创建请求一旦冻结项目归属，重试必须继续使用同一组参数和请求键。
      if (row.conversationId || row.pending) throw new Error('请先核对上一次提交，再更改项目。');
      if (row.projectId === (projectId ?? undefined)) return row;
      row.projectId = projectId ?? undefined;
      return this.put(rows, row);
    });
  }

  async save(scope: string, data: DraftData, pristineOnly = false) {
    // No binary data is cloned into the versioned row or the memory mirror.
    const snapshot = structuredClone(hasEmbedded(data) ? await lightweight(data) : data);
    let retired: string[] = [];
    const saved = await transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      if (pristineOnly && (row.revision || row.pending)) return row;
      if (snapshot.deepSearchKey && snapshot.deepSearchKey === row.consumedSearchKey) {
        snapshot.deepSearch = false;
        snapshot.deepSearchKey = undefined;
      }
      if (sameDraft(row.data, snapshot)) return row;
      const old = mediaKeys(row);
      row.data = snapshot;
      const live = mediaKeys(row);
      retired = [...old].filter(key => !live.has(key));
      row.revision += 1;
      return this.put(rows, row);
    });
    await Promise.all(retired.map(forgetImageBytes));
    return saved;
  }

  prepare(scope: string, expected: number, intent: PendingSubmission['intent'], context = '', followup?: FollowupAnchor,
    guidance?: GuidanceTarget, expectedRuntimeRevision?: number) {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      if (row.pending) throw new Error('请先核对上一次提交，不能另建请求。');
      if (row.revision !== expected) throw new Error('草稿已更新，请确认当前内容后重试。');
      const data = structuredClone(row.data);
      if (intent !== 'materials' && !data.content.trim() && !(intent === 'send' && data.attachments?.length)) throw new Error('请先填写消息。');
      if (intent === 'guidance' && (!row.conversationId || !guidance))
        throw new Error('未找到可恢复的暂停任务。');
      if(data.attachments?.length && (intent==='guidance'||intent==='research')) throw new Error('此操作仅支持文字，请先移除图片或使用普通消息。');
      row.pending = { id: crypto.randomUUID(), intent, revision: row.revision, data,
        creation: {
          title: intent !== 'materials' ? (data.content.trim().slice(0, 30) || '图片对话') : '新对话', request_key: crypto.randomUUID(),
          ...(row.projectId ? { project_id: row.projectId } : {}),
        },
        body: { content: intent === 'send' && context ? data.content + '\n\n' + context : data.content,
          ...(intent==='send' && data.attachments?.length ? {attachment_ids:data.attachments.filter(a=>!a.file).map(a=>a.id)}:{}),
          source_ids: data.selected, publication_mode: data.mode,
          knowledge_only: data.knowledgeOnly, delegation: data.delegation,
          ...(intent === 'send' && data.searchFocus ? { search_focus: data.searchFocus } : {}),
          ...(intent === 'send' && data.deepSearch && !data.knowledgeOnly ? { deep_search: true } : {}),
          ...(data.knowledgeMode ? { knowledge_mode: true } : {}),
          reasoning_effort: data.reasoning, request_key: crypto.randomUUID(),
          ...(intent === 'send' && guidance ? {
            replace_paused_run_id: guidance.runId, replace_paused_generation: guidance.generation,
          } : {}),
          ...(!data.knowledgeOnly && data.browserMode ? { browser_mode: data.browserMode } : {}),
          ...(data.ragScope && data.ragScope !== 'auto' ? {
            rag_scope: data.ragScope, collection_ids: data.ragScope === 'collections' ? data.collectionIds ?? [] : [],
          } : {}),
        },
        ...(intent === 'send' && followup ? { followup } : {}),
        ...(intent === 'guidance' && guidance ? { guidance } : {}),
        ...(intent === 'research' && row.conversationId && expectedRuntimeRevision !== undefined ? { expectedRuntimeRevision } : {}),
        needsSettings: !row.conversationId, stage: row.conversationId ? 'message' : 'creation',
        state: 'unknown', uncertain: false, error: '' };
      return this.put(rows, row);
    });
  }

  bind(scope: string, pendingId: string, conversationId: string) {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      if (row.pending?.id !== pendingId) return row;
      if (row.conversationId && row.conversationId !== conversationId) throw new Error('创建回执的会话身份不一致。');
      const alias: Row | undefined = await rows.get(this.pointer(`conversation:${conversationId}`));
      if (alias && alias.scope !== scope) throw new Error('该会话已有另一份草稿，需先核对。');
      row.conversationId = conversationId;
      row.pending.stage = row.pending.needsSettings ? 'settings' : 'message';
      rows.put({ key: this.pointer(`conversation:${conversationId}`), namespace: this.namespace, kind: 'pointer', scope } satisfies Pointer);
      return this.put(rows, row);
    });
  }

  /** 上传成功即独立记账；429/恢复时不重传已成功的图片，也不覆盖新输入。 */
  replaceDraftImage(scope:string,id:string,localId:string,image:DraftImage) {
    return transaction('readwrite',async rows=>{
      const row=await this.load(rows,scope);
      this.writable(row);
      if(row.pending?.id!==id)return row;
      const replace=(items:DraftImage[]=[])=>items.map(item=>item.id===localId?image:item);
      const images=replace(row.pending.data.attachments);
      row.pending.data={...row.pending.data,attachments:images};
      row.pending.body.attachment_ids=images.filter(item=>!item.file).map(item=>item.id);
      if(row.data.attachments?.some(item=>item.id===localId))row.data={...row.data,attachments:replace(row.data.attachments)};
      return this.put(rows,row);
    });
  }

  updatePending(scope: string, id: string, patch: Partial<Pick<PendingSubmission, 'stage' | 'state' | 'error' | 'needsSettings' | 'uncertain'>> | 'rate_limited') {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      if (row.pending?.id !== id) return row;
      // 同一事务核实请求身份与最新不确定状态，限流只解除本次明确未受理的提交。
      if (patch === 'rate_limited') {
        if (!row.pending.uncertain) row.pending = null;
      } else Object.assign(row.pending, patch);
      return this.put(rows, row);
    });
  }

  complete(scope: string, id: string, runId?: string) {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      if (row.deleted || row.pending?.id !== id) return row;
      const sent = row.pending;
      // 只退休实际发送的正文版本；保留当前会话已挂载的向量知识库，方便多轮连续追问。
      if (sent.intent === 'guidance' && row.revision === sent.revision && sameDraft(row.data, sent.data)) {
        row.data = { ...row.data, content: '' };
        row.revision += 1;
      } else if (sent.intent !== 'materials' && row.revision === sent.revision && sameDraft(row.data, sent.data)) {
        row.data = {
          ...row.data,
          content: '',
          selected: [],
          attachments: undefined,
          ...(sent.intent === 'send' ? { deepSearch: false, deepSearchKey: undefined } : {}),
          researchMode: undefined, researchPlanMode: undefined,
        };
        row.revision += 1;
      }
      if (sent.body.deep_search) {
        row.consumedSearchKey = sent.data.deepSearchKey;
        if (row.data.deepSearch && row.data.deepSearchKey === sent.data.deepSearchKey) {
          row.data = { ...row.data, deepSearch: false, deepSearchKey: undefined };
          row.revision += 1;
        }
      }
      row.lastAccepted = { id, runId, intent: sent.intent, ...(sent.followup ? { followup: sent.followup } : {}) };
      row.pending = null;
      return this.put(rows, row);
    });
  }

  releasePending(scope: string, id: string) {
    return transaction('readwrite', async (rows) => {
      const row = await this.load(rows, scope);
      this.writable(row);
      if (row.pending?.id !== id || !canReleasePending(row.pending))
        throw new Error('尚未确认原请求未受理，需继续核对。');
      row.pending = null;
      return this.put(rows, row);
    });
  }

  async removeConversation(conversationId: string) {
    const retired = await transaction('readwrite', async (rows) => {
      const all: Row[] = await rows.all(this.namespace);
      const targets = all.filter((row): row is DraftRecord => row.kind === 'draft' && row.conversationId === conversationId);
      if (!targets.length) {
        const scope = `conversation:${conversationId}`;
        targets.push({ key: this.key(scope), namespace: this.namespace, kind: 'draft', scope, conversationId,
          revision: 0, change: 0, data: emptyDraft(), pending: null, deleted: true, updatedAt: Date.now() });
      }
      const retired = new Set(targets.flatMap(row => [...mediaKeys(row)]));
      for (const row of targets) {
        row.deleted = true; row.data = emptyDraft(); row.pending = null;
        delete row.lastAccepted;
        row.revision += 1;
        this.put(rows, row);
      }
      // 保留最小墓碑，旧标签页迟到的保存不能复活已删除的正文/提交。
      return retired;
    });
    await Promise.all([...retired].map(forgetImageBytes));
  }
}
