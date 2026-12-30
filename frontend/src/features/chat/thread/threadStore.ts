import { probeSessionOnStreamError } from '../../../shared/auth/auth';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, messageOf } from '../../../shared/api/api';
import type { SearchFocus } from '../../../shared/types/search';
import type { ChatAttachmentView, Conversation, Message, Run } from '../../../shared/types/types';
import type { MCPInputRequest } from '../../runs/MCPInputForm';

export type ThreadSettings = { permission_mode: string; reasoning_effort: string; revision: number };
export type RunPreferences = {
  search_focus?: SearchFocus | null;
  rag_scope: 'auto' | 'all' | 'collections';
  collection_ids: string[];
  stale_collection_ids: string[];
  knowledge_mode: boolean;
  publication_mode: 'ask' | 'preview' | 'direct';
  knowledge_only: boolean;
  delegation: boolean;
  browser_mode: 'launch' | 'attach' | null;
};
export type PlanResolutionAnswer = {
  choice?: string;
  feedback?: string;
  plan_version?: number | null;
  kept_previous?: boolean;
};
export type ThreadItem = {
  question_id?: string;
  request?: ThreadQuestion['request'];
  answer?: PlanResolutionAnswer | null;
  resolved_at?: string | null;
  attachments?: ChatAttachmentView[];
  id: string;
  reason?: string;
  attempt?: number;
  max_attempts?: number;
  delay_seconds?: number;
  from_model?: string;
  to_model?: string;
  kind: 'plan_proposal' | 'model_resilience' | 'reasoning' | 'tool_call' | 'subagent' | 'steer' | 'assistant_text' | 'turn_attachment' | 'user_message';
  content?: string;
  status?: string;
  aborted?: boolean;
  message_id?: string;
  created_at?: string;
  name?: string;
  summary?: string;
  arguments?: unknown;
  result?: unknown;
  duration_ms?: number;
  artifact_id?: string;
  capture_id?: string;
  capture?: { artifact_id?: string; image_url?: string; title?: string; source_id?: string };
  run_id?: string;
};
export type ThreadTurn = Run & {
  user_message?: Message | null;
  items: ThreadItem[];
  conversation_sequence?: number;
  queued_behind?: boolean;
  request_key?: string;
};
export type QueueItem = { attachments?: ChatAttachmentView[]; id: string; content: string; conversation_sequence: number; request_key?: string };
export type ThreadQuestion = {
  id: string; run_id: string; root_id?: string; revision: number; kind?: string;
  request: { question: string; focus?: SearchFocus; ttl_hours?: number; max_read_pages?: number;
    plan_md?: string; goal?: string; scope?: string; constraints?: string; acceptance_criteria?: string;
    expected_capabilities?: string[]; human_redlines?: string[]; is_revision?: boolean; revision_reason?: string;
    required_nodes?: {question:string;criteria:string;parent_index?:number|null}[];
    optional_nodes?: {question:string;criteria:string;parent_index?:number|null}[];
    plan_id?: string; dimensions?: string[]; time_range?: 'day' | 'week' | 'month' | 'year' | null; options?: string[]; context?: string; requests?: MCPInputRequest[] };
};
export type ThreadApproval = {
  id: string; run_id: string; root_id?: string; fingerprint: string; tool_name: string;
  arguments: Record<string, unknown>; cwd?: string; protocol?: 'mcp'; description?: string;
};
export type ThreadSnapshot = {
  conversation: Conversation & { runtime_settings?: ThreadSettings; runtime_revision?: number };
  last_run_preferences?: RunPreferences | null;
  event_cursor: number;
  turns: ThreadTurn[];
  older_cursor: string | null;
  newer_cursor: string | null;
  active_turn_id: string | null;
  waiting_turn_ids: string[];
  active_question: ThreadQuestion | null;
  active_approval: ThreadApproval | null;
  queue: { items: QueueItem[]; total: number; next_after: number | null };
};
export type ThreadEvent = {
  sequence: number;
  kind: string;
  run_id: string | null;
  data: {
    turn?: Partial<ThreadTurn>;
    item?: ThreadItem;
    delta?: string;
    existing_only?: boolean;
    queue_item?: QueueItem;
    question?: ThreadQuestion | null;
    approval?: ThreadApproval | null;
    active_turn_id?: string | null;
    waiting_turn_ids?: string[];
    conversation?: ThreadSnapshot['conversation'];
  };
};

function updateItem(items: ThreadItem[], patch: ThreadItem, event: ThreadEvent) {
  const index = items.findIndex((item) => item.id === patch.id);
  if (event.kind === 'steer_stale') return items.filter((item) => item.id !== patch.id);
  if (event.data.existing_only && index === -1) return items;
  const item = { ...items[index], ...patch };
  const delta = event.data.delta;
  if (delta !== undefined) item.content = (items[index]?.content ?? '') + delta;
  if (event.kind === 'steer_applied') return [...items.filter((previous) => previous.id !== patch.id), item];
  return index === -1 ? [...items, item] : items.map((previous, i) => i === index ? item : previous);
}

const waiting = ['waiting_input', 'waiting_children', 'interrupted', 'paused'];
const active = ['running', 'waiting_children', 'waiting_input'];
const removedFromQueue = ['turn_started', 'queue_withdrawn', 'turn_cancelled', 'turn_finished'];

export function reduceThreadEvent(snapshot: ThreadSnapshot, event: ThreadEvent): ThreadSnapshot {
  if (event.sequence !== snapshot.event_cursor + 1) return snapshot;
  const { data, run_id: runId, kind } = event;
  let { turns, queue, active_turn_id: activeId, waiting_turn_ids: waitingIds } = snapshot;
  const waitingInQueue = data.turn?.queued_behind && data.turn.status === 'queued';
  const hiddenTurn = kind === 'queue_withdrawn' || ['withdrawn', 'guidance'].includes(data.turn?.outcome?.kind ?? '');
  if (runId && hiddenTurn) {
    turns = turns.filter((turn) => turn.id !== runId);
    if (activeId === runId) activeId = null;
    waitingIds = waitingIds.filter((id) => id !== runId);
  } else if (runId && (data.turn || data.item) && !waitingInQueue) {
    const previous = turns.find((turn) => turn.id === runId);
    const item = data.item;
    const next = {
      ...previous, ...data.turn, id: runId,
      items: item ? updateItem(previous?.items ?? [], item, event)
        : previous?.items ?? data.turn?.items ?? [],
    } as ThreadTurn;
    if (previous) turns = turns.map((turn) => turn === previous ? next : turn);
    else if (data.turn) turns = [...turns, next];
    if (data.turn?.status) {
      if (active.includes(next.status) && !next.cancel_requested) activeId = runId;
      else if (activeId === runId) activeId = null;
      if (waiting.includes(next.status) && !next.cancel_requested) {
        if (!waitingIds.includes(runId)) waitingIds = [...waitingIds, runId];
      } else waitingIds = waitingIds.filter((id) => id !== runId);
    }
  }
  if (data.queue_item) {
    const item = data.queue_item;
    const existing = queue.items.some(({ id }) => id === item.id);
    const items = [...queue.items.filter(({ id }) => id !== item.id), item]
      .sort((a, b) => a.conversation_sequence - b.conversation_sequence);
    queue = { ...queue, items, total: queue.total + (existing || kind === 'queue_updated' ? 0 : 1) };
  } else if (removedFromQueue.includes(kind) && queue.items.some(({ id }) => id === runId)) {
    queue = { ...queue, total: queue.total - 1, items: queue.items.filter(({ id }) => id !== runId) };
  }
  return {
    ...snapshot, turns, queue, event_cursor: event.sequence,
    active_turn_id: data.active_turn_id === undefined ? activeId : data.active_turn_id,
    waiting_turn_ids: data.waiting_turn_ids ?? waitingIds,
    active_question: data.question === undefined ? snapshot.active_question : data.question,
    active_approval: data.approval === undefined ? snapshot.active_approval : data.approval,
    conversation: data.conversation ? { ...snapshot.conversation, ...data.conversation } : snapshot.conversation,
  };
}

type Page = 'older' | 'newer' | 'latest' | 'queue';
type ThreadView = { path?: string; anchor?: string | null; snapshot: ThreadSnapshot | null; error: string; reconnecting: boolean; loading: boolean };
const empty: ThreadView = { snapshot: null, error: '', reconnecting: false, loading: false };

/** 会话切换时关闭旧订阅；同一窗口内，状态与条目的增量只消费连续序号。 */
export function useThreadStore(conversationId: string | undefined, anchor: string | null,
  onEvent?: (event: ThreadEvent) => void) {
  const notify = useRef(onEvent);
  useEffect(() => { notify.current = onEvent; }, [onEvent]);
  const path = conversationId ? `/api/conversations/${encodeURIComponent(conversationId)}` : undefined;
  const [view, render] = useState<ThreadView>(empty);
  const current = useRef(view);
  const lifetime = useRef<AbortController | null>(null);
  function publish(next: ThreadView) {
    current.current = next;
    render(next);
  }

  useEffect(() => {
    if (!path) {
      publish(empty);
      return;
    }
    const controller = new AbortController();
    lifetime.current = controller;
    let stream: EventSource | undefined;
    let retry: number | undefined;
    let retryDelay = 500;
    function clearRetry() {
      window.clearTimeout(retry);
      retry = undefined;
    }
    function closeStream() {
      const previous = stream;
      stream = undefined;
      previous?.close();
    }
    publish({ ...empty, path, anchor, loading: true });
    function subscribe(cursor: number) {
      closeStream();
      clearRetry();
      if (controller.signal.aborted || typeof EventSource === 'undefined') return;
      const connection = new EventSource(`${path}/events?after=${cursor}`);
      stream = connection;
      const isCurrent = () => !controller.signal.aborted && stream === connection;
      connection.onopen = () => {
        if (!isCurrent()) return;
        clearRetry();
        retryDelay = 500;
        publish({ ...current.current, reconnecting: false });
      };
      connection.onerror = async () => {
        if (!isCurrent()) return;
        const probe = probeSessionOnStreamError(connection);
        if (probe && await probe) { clearRetry(); return; }
        if (!isCurrent()) return;
        publish({ ...current.current, reconnecting: true });
        // CONNECTING 由浏览器原生重连。遇到非 200 等终止错误才重建事件源。
        if (connection.readyState === EventSource.CLOSED && retry === undefined) {
          retry = window.setTimeout(() => subscribe(current.current.snapshot?.event_cursor ?? cursor), retryDelay);
          retryDelay = Math.min(retryDelay * 2, 5000);
        }
      };
      connection.addEventListener('closed', () => {
        if (!isCurrent()) return;
        closeStream();
        clearRetry();
        publish({ ...current.current, error: '该会话已删除。', reconnecting: false });
      });
      connection.addEventListener('conversation', (message) => {
        if (!isCurrent() || !current.current.snapshot) return;
        try {
          const event = JSON.parse(message.data) as ThreadEvent;
          const snapshot = current.current.snapshot;
          if (event.sequence <= snapshot.event_cursor) return;
          if (event.sequence !== snapshot.event_cursor + 1) throw new Error('事件序号不连续');
          publish({ ...current.current, snapshot: reduceThreadEvent(snapshot, event), reconnecting: false });
          notify.current?.(event);
        } catch {
          // 原生自动重连从最后收到的 ID 恢复；发现缓存异常时则从最后应用的 ID 恢复。
          closeStream();
          clearRetry();
          publish({ ...current.current, reconnecting: true });
          retry = window.setTimeout(() => subscribe(current.current.snapshot?.event_cursor ?? cursor), 350);
        }
      });
    }
    async function load() {
      if (controller.signal.aborted) return;
      try {
        const query = anchor ? '?message_id=' + encodeURIComponent(anchor) : '';
        const snapshot = await api<ThreadSnapshot>(`${path}/snapshot${query}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        publish({ ...current.current, snapshot, loading: false, reconnecting: false });
        subscribe(snapshot.event_cursor);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
          publish({ ...current.current, loading: false, error: messageOf(failure) });
          return;
        }
        publish({ ...current.current, reconnecting: true });
        retry = window.setTimeout(() => void load(), 1000);
      }
    }
    // 丢弃同一轮挂载中已经被 React StrictMode 清理的订阅，避免发送重复快照请求。
    queueMicrotask(() => void load());
    return () => {
      controller.abort();
      closeStream();
      clearRetry();
    };
  }, [path, anchor]);

  const page = useCallback(async (direction: Page) => {
    const latest = current.current;
    const controller = lifetime.current;
    if (!controller || controller.signal.aborted || !latest.snapshot || latest.path !== path || latest.loading) return;
    const { snapshot } = latest;
    const cursor = direction === 'older' ? snapshot.older_cursor : direction === 'newer' ? snapshot.newer_cursor : null;
    const after = direction === 'queue' ? snapshot.queue.next_after : null;
    if (direction !== 'latest' && cursor === null && after === null) return;
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : after === null ? '' : '?queue_after=' + after;
    publish({ ...latest, loading: true, error: '' });
    try {
      const loaded = await api<ThreadSnapshot>(`${path}/snapshot${query}`, { signal: controller.signal });
      const existing = current.current.snapshot;
      if (controller.signal.aborted || !existing) return;
      if (direction === 'queue') {
        const byId = new Map(loaded.queue.items.map((item) => [item.id, item]));
        existing.queue.items.forEach((item) => byId.set(item.id, item));
        for (const turn of existing.turns) if (turn.status !== 'queued') byId.delete(turn.id);
        const items = [...byId.values()].sort((a, b) => a.conversation_sequence - b.conversation_sequence);
        publish({ ...current.current, loading: false, snapshot: {
          ...existing, queue: { ...existing.queue, items, next_after: loaded.queue.next_after },
        } });
        return;
      }
      const existingById = new Map(existing.turns.map((turn) => [turn.id, turn]));
      const different = loaded.turns.map((turn) => existingById.get(turn.id) ?? turn);
      const sequence = direction === 'older' ? [...different, ...existing.turns]
        : direction === 'newer' ? [...existing.turns, ...different] : different;
      publish({ ...current.current, loading: false, snapshot: {
        ...existing, turns: [...new Map(sequence.map((turn) => [turn.id, turn])).values()],
        older_cursor: direction === 'newer' ? existing.older_cursor : loaded.older_cursor,
        newer_cursor: direction === 'older' ? existing.newer_cursor : loaded.newer_cursor,
      } });
    } catch (failure) {
      if (!controller.signal.aborted) publish({ ...current.current, loading: false, error: messageOf(failure) });
    }
  }, [path]);

  const patch = useCallback((update: (snapshot: ThreadSnapshot) => ThreadSnapshot) => {
    const latest = current.current;
    if (latest.path === path && latest.snapshot) publish({ ...latest, snapshot: update(latest.snapshot) });
  }, [path]);

  return { ...(view.path === path && view.anchor === anchor ? view : { ...empty, loading: Boolean(path) }), page, patch };
}
