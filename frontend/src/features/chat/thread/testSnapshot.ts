import type { ThreadSnapshot, ThreadTurn } from './threadStore';

export function testTurn(fields: Partial<ThreadTurn> & { id: string }): ThreadTurn {
  return {
    root_id: fields.id, parent_id: null, conversation_id: 'conversation', kind: 'agent', status: 'completed',
    items: [], checkpoint_id: fields.id, generation: 1, task: '', outcome: {},
    input: { source_ids: [], publication_mode: 'ask', delegation: true, knowledge_only: false },
    budgets: { model_requests: 4, tool_calls: 4, searches: 4, active_seconds: 120 },
    tool_calls: 0, searches: 0, active_ms: 0, cancel_requested: false, stop_reason: null, created_at: '', last_event: 1,
    ...fields,
  };
}

export function testSnapshot(id: string, fields: Partial<ThreadSnapshot> = {}): ThreadSnapshot {
  return {
    event_cursor: 1, turns: [], active_turn_id: null, waiting_turn_ids: [],
    active_question: null, active_approval: null, older_cursor: null, newer_cursor: null,
    queue: { items: [], total: 0, next_after: null },
    ...fields,
    conversation: {
      id, title: '测试会话',
      runtime_settings: { permission_mode: 'ask', reasoning_effort: 'default', revision: 0 },
      ...fields.conversation,
    },
  };
}
