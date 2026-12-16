import {setProtected, unauthorized} from '../../../shared/auth/auth';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reduceThreadEvent, useThreadStore, type ThreadSnapshot } from './threadStore';

function snapshot(): ThreadSnapshot {
  return {
    conversation: { id: 'thread', title: '测试会话' },
    event_cursor: 1,
    turns: [{
      id: 'turn', root_id: 'turn', parent_id: null, conversation_id: 'thread', kind: 'agent', status: 'running',
      items: [], checkpoint_id: 'turn', generation: 1, task: '一轮对话', outcome: {},
      input: { source_ids: [], publication_mode: 'ask', delegation: true, knowledge_only: false },
      budgets: { model_requests: 4, tool_calls: 4, searches: 4, active_seconds: 120 },
      tool_calls: 0, searches: 0, active_ms: 0, cancel_requested: false, stop_reason: null, created_at: '', last_event: 1,
    }],
    active_turn_id: 'turn', waiting_turn_ids: [], active_question: null, active_approval: null,
    older_cursor: null, newer_cursor: null,
    queue: { items: [{ id: 'next', content: '第二条', conversation_sequence: 2 }], total: 1, next_after: null },
  };
}

function event(sequence: number, kind: string, data: Record<string, unknown>, run_id = 'turn') {
  return { sequence, kind, data, run_id, run_sequence: sequence, created_at: '2026-12-04T01:00:00Z' };
}

describe('会话事件投影', () => {
  it('按序交错，完成沿用流式条目的身份，重复和带缺口的事件不变更状态', () => {
    const reasoning = event(2, 'item_delta', { item: { id: 'thinking', kind: 'reasoning' }, delta: '思考' });
    const steer = event(3, 'steer_received', { item: { id: 'steer', kind: 'steer', content: '换个方向' } });
    const reply = event(4, 'item_delta', { item: { id: 'reply', kind: 'assistant_text' }, delta: '半句' });
    let state = reduceThreadEvent(snapshot(), reasoning);
    expect(reduceThreadEvent(state, reasoning)).toBe(state);
    expect(reduceThreadEvent(state, reply)).toBe(state);
    state = reduceThreadEvent(reduceThreadEvent(state, steer), reply);
    state = reduceThreadEvent(state, event(5, 'item_completed', {
      item: { id: 'reply', kind: 'assistant_text', aborted: true },
    }));
    expect(state.turns[0].items.map(({ id }) => id)).toEqual(['thinking', 'steer', 'reply']);
    expect(state.turns[0].items[2]).toMatchObject({ id: 'reply', content: '半句', aborted: true });
  });

  it('领取排队项时原子移除浮条并将实际消息呈现在轮次', () => {
    const edited = reduceThreadEvent(snapshot(), event(2, 'queue_updated', {
      queue_item: { id: 'next', content: '改后的消息', conversation_sequence: 2 },
    }, 'next'));
    expect(edited.queue.items[0]).toMatchObject({ content: '改后的消息', conversation_sequence: 2 });
    const started = reduceThreadEvent(edited, event(3, 'turn_started', {
      turn: { id: 'next', status: 'running', user_message: { id: 'message', content: '改后的消息' } },
    }, 'next'));
    expect(started.queue).toMatchObject({ total: 0, items: [] });
    expect(started.turns.at(-1)?.user_message?.content).toBe('改后的消息');
  });

  it('刷新后新增排队消息直到领取才进入时间线，保持实际领取顺序', () => {
    let state = snapshot();
    state = reduceThreadEvent(state, event(2, 'turn_queued', {
      turn: { status: 'queued', queued_behind: true },
      queue_item: { id: 'third', content: '第三条', conversation_sequence: 3 },
    }, 'third'));
    expect(state.queue.items.map(({ id }) => id)).toEqual(['next', 'third']);
    expect(state.turns.map(({ id }) => id)).toEqual(['turn']);
    state = reduceThreadEvent(state, event(3, 'turn_finished', { turn: { status: 'completed' } }));
    state = reduceThreadEvent(state, event(4, 'turn_started', { turn: { status: 'running' } }, 'next'));
    state = reduceThreadEvent(state, event(5, 'turn_finished', { turn: { status: 'completed' } }, 'next'));
    state = reduceThreadEvent(state, event(6, 'turn_started', { turn: { status: 'running' } }, 'third'));
    expect(state.turns.map(({ id }) => id)).toEqual(['turn', 'next', 'third']);
    expect(state.queue.items).toEqual([]);
  });

  it.each([
    ['queue_withdrawn', 'withdrawn'], ['queue_withdrawn', 'guidance'],
    ['turn_cancelled', 'withdrawn'], ['turn_cancelled', 'guidance'],
  ])('%s / %s 移出队列且不创建时间线轮次', (kind, outcome) => {
    const state = reduceThreadEvent(snapshot(), event(2, kind, {
      turn: { status: 'cancelled', outcome: { kind: outcome } },
    }, 'next'));
    expect(state.turns.map(({ id }) => id)).toEqual(['turn']);
    expect(state.queue).toMatchObject({ items: [], total: 0 });
    expect(state.active_turn_id).toBe('turn');
  });

  it('撤回已显示的单槽排队轮次时，移除原轮次与关联的活动和等待标记', () => {
    const initial = snapshot();
    initial.turns = [{ ...initial.turns[0], id: 'next', root_id: 'next', status: 'queued' }];
    initial.active_turn_id = 'next';
    initial.waiting_turn_ids = ['next', 'other'];
    initial.queue = { items: [], total: 0, next_after: null };
    const state = reduceThreadEvent(initial, event(2, 'queue_withdrawn', {}, 'next'));
    expect(state.turns).toEqual([]);
    expect(state.active_turn_id).toBeNull();
    expect(state.waiting_turn_ids).toEqual(['other']);
  });
});

class TestEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: TestEventSource[] = [];
  readyState = TestEventSource.CONNECTING;
  onopen?: () => void;
  onerror?: () => void;

  constructor(readonly url: string) {
    super();
    TestEventSource.instances.push(this);
  }

  close() {
    this.readyState = TestEventSource.CLOSED;
  }

  open() {
    this.readyState = TestEventSource.OPEN;
    this.onopen?.();
  }

  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror?.();
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  TestEventSource.instances = [];
});

it('protected stream closes without reconnecting after session loss',async()=>{
  vi.useFakeTimers()
  vi.stubGlobal('EventSource',TestEventSource)
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url.endsWith('session')?{auth_enabled:true,authenticated:false}:snapshot())))
  const expired=vi.fn()
  window.addEventListener(unauthorized,expired)
  setProtected(true)
  try{
   renderHook(()=>useThreadStore('thread',null))
   await act(async()=>vi.advanceTimersByTimeAsync(0))
   const [initial]=TestEventSource.instances
   const close=vi.spyOn(initial,'close')
   await act(async()=>{initial.fail(TestEventSource.CLOSED);await vi.advanceTimersByTimeAsync(6000)})
   expect(close).toHaveBeenCalled()
   expect(expired).toHaveBeenCalledOnce()
   expect(TestEventSource.instances).toHaveLength(1)
  }finally{setProtected(false);window.removeEventListener(unauthorized,expired)}
})

it('CLOSED 从最新游标退避重连，浏览器自动重连和已取消订阅不另起连接', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', TestEventSource);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(snapshot())));
  const tick = (milliseconds: number) => act(async () => vi.advanceTimersByTimeAsync(milliseconds));
  const { result, unmount } = renderHook(() => useThreadStore('thread', null));
  await tick(0);
  const [initial] = TestEventSource.instances;
  expect(initial.url).toBe('/api/conversations/thread/events?after=1');
  act(() => {
    initial.open();
    initial.dispatchEvent(new MessageEvent('conversation', { data: JSON.stringify(event(2, 'item_delta', {
      item: { id: 'last', kind: 'assistant_text' }, delta: '已接收',
    })) }));
    initial.fail(TestEventSource.CONNECTING);
  });
  expect(result.current.snapshot?.event_cursor).toBe(2);
  expect(result.current.reconnecting).toBe(true);
  await tick(5000);
  expect(TestEventSource.instances).toHaveLength(1);

  act(() => {
    initial.fail(TestEventSource.CLOSED);
    initial.fail(TestEventSource.CLOSED);
  });
  await tick(499);
  expect(TestEventSource.instances).toHaveLength(1);
  await tick(1);
  const firstRetry = TestEventSource.instances[1];
  expect(firstRetry?.url).toBe('/api/conversations/thread/events?after=2');

  act(() => {
    initial.fail(TestEventSource.CLOSED);
    firstRetry.fail(TestEventSource.CLOSED);
  });
  await tick(999);
  expect(TestEventSource.instances).toHaveLength(2);
  await tick(1);
  const secondRetry = TestEventSource.instances[2];
  expect(secondRetry?.url).toBe('/api/conversations/thread/events?after=2');

  let latest = secondRetry;
  for (const delay of [2000, 4000, 5000, 5000]) {
    const count = TestEventSource.instances.length;
    act(() => latest.fail(TestEventSource.CLOSED));
    await tick(delay - 1);
    expect(TestEventSource.instances).toHaveLength(count);
    await tick(1);
    expect(TestEventSource.instances).toHaveLength(count + 1);
    latest = TestEventSource.instances[count];
  }
  act(() => latest.open());
  expect(result.current.reconnecting).toBe(false);

  const count = TestEventSource.instances.length;
  act(() => latest.fail(TestEventSource.CLOSED));
  await tick(500);
  const afterOpen = TestEventSource.instances[count];
  expect(afterOpen?.url).toBe('/api/conversations/thread/events?after=2');
  act(() => afterOpen.fail(TestEventSource.CLOSED));
  unmount();
  await tick(5000);
  expect(TestEventSource.instances).toHaveLength(count + 1);
});

it('收到会话删除事件后清理待执行重连并忽略旧连接错误', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', TestEventSource);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(snapshot())));
  const { result } = renderHook(() => useThreadStore('thread', null));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const [connection] = TestEventSource.instances;
  act(() => {
    connection.fail(TestEventSource.CLOSED);
    connection.dispatchEvent(new Event('closed'));
    connection.fail(TestEventSource.CLOSED);
  });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(result.current.error).toBe('该会话已删除。');
  expect(result.current.reconnecting).toBe(false);
  expect(TestEventSource.instances).toHaveLength(1);
});
