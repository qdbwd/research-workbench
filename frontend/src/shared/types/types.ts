// 与 HTTP 合同对应的业务类型；运行状态与业务结果分别表示，避免“结束=成功”。
export type Conversation = { id: string; title: string; selected_learning_task_id?: string | null;
  project_id?: string | null; project_revision?: number; pinned?: boolean; archived_at?: string | null;
  manual_unread?: boolean;
  forked_from_conversation_id?: string | null; forked_from_message_id?: string | null };
export type ConversationProject = { id: string; name: string; pinned: boolean };
export type ChatAttachmentView = {
  id: string; kind: 'image'; filename: string; mime_type: string;
  bytes_size: number; width: number; height: number; url: string;
};
export type Message = {
  attachments?: ChatAttachmentView[];
  id: string;
  run_id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
};
export type Budgets = {
  model_requests: number;
  tool_calls: number;
  searches: number;
  active_seconds: number;
};
export type Usage = {
  root_used: number;
  total_tokens?: number | null;
  root_limit: number | null;
};
export type RunOutputCounts = {
  web_snapshots?: number;
  drafts: number;
  deliveries: number;
  captured_sources: number;
  research_map_updates: number;
  research_focus_updates: number;
  research_deliveries: number;
  research_experiments: number;
  screenshots?: number;
  published_documents?: number;
  total: number;
};

export type Run = {
  id: string;
  root_id: string;
  parent_id: string | null;
  conversation_id: string | null;
  kind: 'agent' | 'material' | 'context_compaction' | 'memory_classification' | 'evolution_review' | 'research_start' | 'conversation_fork';
  origin?: string;
  task: string;
  status: string;
  generation: number;
  result_version?: number;
  checkpoint_id: string;
  output_counts?: RunOutputCounts;
  details_available?: boolean;
  details_expires_at?: string | null;
  lifecycle_state?: string;
  user_deleted_at?: string | null;
  resumable?: boolean;
  input: {
    publication_mode: 'ask' | 'preview' | 'direct';
    knowledge_only: boolean;
    delegation: boolean;
    source_ids: string[];
    research?: { branch_id: string; branch_name?: string; task_id: string; task_title?: string; automatic_round?: number };
  };
  budgets: Budgets;
  model_usage?: Usage;
  tool_calls: number;
  searches: number;
  active_ms: number;
  cancel_requested: boolean;
  pause_requested?: boolean;
  question_count?: number;
  child_count?: number;
  stop_reason: string | null;
  created_at: string;
  finished_at?: string | null;
  last_event: number;
  outcome: {
    research_task_id?: string;
    kind?: string;
    message?: string;
    answer?: string;
    draft_ids?: string[];
    published_ids?: string[];
    source_id?: string;
    source_version_id?: string;
    target_root_id?: string;
  };
};
export type RunEvent = {
  sequence: number;
  kind: string;
  data: Record<string, unknown>;
  created_at: string;
};
export type Guidance = {
  id: string;
  message_id: string;
  target_root_id: string;
  target_generation: number;
  user_sequence: number;
  status: 'pending' | 'applied' | 'stale';
  result: { reason?: string; authorization_error?: string };
};
export type VersionFallback = { requested_version_missing?: boolean; requested_version_id?: string };
export type Knowledge = VersionFallback & {
  deleted_at?: string | null;
  id: string;
  document_id: string;
  version_id: string;
  version: number;
  title: string;
  body: string;
  summary: string;
  category: string;
  tags: string[];
  archived: boolean;
  relations?: { target_id: string; label: string }[];
  snippet?: string;
};
export type Change = {
  action: 'create' | 'update' | 'archive' | 'restore';
  document_id: string;
  title: string;
  body: string;
  base_version_id?: string;
  restore_version_id?: string;
  summary?: string;
  tags?: string[];
  category?: string;
  relations?: { target_id: string; label: string }[];
};
export type ChangeSet = {
  external_source_label?: string | null;
  content_removed?: boolean;
  id: string;
  root_id: string;
  status: string;
  revision: number;
  retention_intent?: 'legacy' | 'temporary' | 'saved';
  operations: Change[];
  before: Record<string, Knowledge>;
  after?: Record<string, Partial<Knowledge>>;
  proactive: boolean;
  requires_impact_confirmation: boolean;
  impact_confirmed: boolean;
  differences: { document_id: string; action: string; diff: string }[];
};
export type Source = {
  id: string;
  title: string;
  kind: string;
  origin: string | null;
  ownership_known?: boolean;
  independently_saved?: boolean;
};
export type SourceDetail = Source & VersionFallback & {
  versions?: { version_id: string; version: number }[];
  content_hash?: string;
  content_hash_kind?: string;
  parser?: string;
  deleted?: boolean;
  version: number;
  version_id: string;
  status: string;
  mime_type: string;
  body_format?: 'text' | 'markdown';
  body_hash?: string | null;
  original_available?: boolean;
  captured_at?: string;
  error?: string;
  segments: {
    id: string;
    position: number;
    page: number | null;
    start: number;
    end: number;
    status: string;
    method: string;
    error?: string;
  }[];
};
export type ModelRecord = {
  id: string;
  run_id: string;
  status: string;
  purpose: string;
  duration_ms: number | null;
  first_token_ms: number | null;
  usage: { total_tokens?: number } | null;
  request: unknown;
  response: unknown;
  error: string | null;
};
