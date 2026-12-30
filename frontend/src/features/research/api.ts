import type { Brief } from './ResearchBrief';
import { send } from '../../shared/api/api';

export type BranchConversation = { id: string; title: string };
export type BranchConversationList = { control_version: number; items: { id: string; active_conversation?: BranchConversation | null }[] };

/** 分支列表显式返回 null 才代表没有活跃对话，未查到记录不能据此覆盖会话。 */
export function resolveBranchConversation(branchId: string | undefined, resource: {
  data: BranchConversationList | null;
  loading: boolean;
  error: string;
}, controlVersion?: number) {
  const conversation = resource.data?.items?.find(branch => branch.id === branchId)?.active_conversation;
  const id = conversation?.id ?? null;
  // 跨请求可能只先刷新了任务：旧列表确认的空会话不能配合较新的绑定控制版本。
  const mismatched = conversation === null && (controlVersion === undefined || resource.data?.control_version !== controlVersion);
  const blocked = resource.error ? '分支会话读取失败'
    : resource.loading || !branchId || mismatched ? '正在核对分支会话'
      : id || conversation === null ? '' : '分支会话读取失败';
  return { id, blocked };
}
export type HistoryConversation = BranchConversation & { created_at: string; superseded_at: string | null };
export type ResearchDocuments = { research_rules_md: string; plan_md?:string; handoff_md: string };
export type MaterialCategory = 'raw' | 'note' | 'experiment' | 'reference';
export type ResearchMaterial = {
  source_id: string; source_version_id: string; title: string; category: MaterialCategory; note: string;
  available: boolean; source_kind: string | null;
};
export type ResearchConversationResult = { task: ResearchTask; conversation: BranchConversation };
export const researchPhases = {
  exploration: '探索澄清',
  investigation: '调研拆解',
  validation: '验证核查',
  synthesis: '综合交付',
} as const;
export type ResearchPhase = keyof typeof researchPhases;

export const researchCapabilities = {
  product_design: '产品设计',
  technical_research: '技术调研',
  experiment_analysis: '实验分析',
} as const;
export type ResearchCapability = keyof typeof researchCapabilities;

export type RevisionSummary = {
  id: string;
  number: number;
  reason: string;
  created_at: string;
};

export type ResearchRevision = RevisionSummary & {
  branch_id: string;
  parent_revision_id: string | null;
  task_removed?: boolean;
  state: {
    brief: Brief;
    phase: ResearchPhase;
    phase_pinned?: boolean;
    custom_instructions?: string;
    skill_names?: string[];
    active_capabilities?: ResearchCapability[];
    capability_source?: 'user' | 'assistant' | null;
    capability_reason?: string;
    capability_override?: ResearchCapability[] | null;
    material_refs?: (Pick<ResearchMaterial, 'source_id' | 'source_version_id' | 'title'> &
      Partial<Pick<ResearchMaterial, 'category' | 'note'>>)[];
    plan_md?:string; plan_status?:string; plan_version?:number; plan_meta?:Record<string,unknown>;
    research_rules_md?: string;
    handoff_md?: string;
  };
};

export type ResearchSummary = {
  id: string;
  title: string;
  home_conversation_id: string | null;
  created_at: string;
  status: string;
  control_version: number;
};

export type ResearchTask = ResearchSummary & {
  main_branch_id: string;
  write_branch_id?: string;
  write_branch_name?: string;
  write_version?: number;
  viewed_branch_id?: string;
  viewed_branch_name?: string;
  viewed_branch_archived?: boolean;
  head: ResearchRevision;
  initial_goal?: string;
  conversation_role?: 'active' | 'history';
  conversation_branch_id?: string;
  conversation_branch_name?: string;
  active_conversation?: BranchConversation | null;
  current_topic?: { id: string; question: string; revision_id: string; branch_id: string } | null;
  workbench?: {
    has_accepted_delivery?: boolean;
    documents?: ResearchDocuments;
    materials?: ResearchMaterial[];
    branch_conversations?: { active: number; history: number };
    home_conversation_title?: string | null;
    counts: {
      map_nodes: number; map_required_total: number; map_required_resolved: number;
      deliveries_total: number; deliveries_pending: number;
      experiments_total: number; experiments_pending: number; experiment_series_total?: number;
      commits_total: number; branches_total: number;
    };
    git: {
      branch_name: string; latest_commit_id: string | null; latest_commit_number: number | null;
      latest_commit_short_hash?: string | null;
      latest_commit_message: string | null; uncommitted_node_changes: number;
      uncommitted_brief_changed: boolean; uncommitted_total: number;
    };
    latest_delivery: {
      id: string; title: string; status: string; source_revision_id: string;
      acceptance_commit_id: string | null; knowledge_draft_id: string | null;
    } | null;
    stage_prompts: Record<ResearchPhase | 'common', string> & { version: number };
    available_skills: { name: string; description: string }[];
  };
};

export function isNewerResearchTask(candidate: ResearchTask, current: ResearchTask) {
  // 切换查看分支时禁止用旧分支的 observed 覆盖新分支 loaded，彻底杜绝多分支数据串态。
  if (candidate.head.branch_id !== current.head.branch_id) return false;
  if (candidate.control_version !== current.control_version) return candidate.control_version > current.control_version;
  const candidateWrite = candidate.write_version ?? 1;
  const currentWrite = current.write_version ?? 1;
  if (candidateWrite !== currentWrite) return candidateWrite > currentWrite;
  return candidate.head.number > current.head.number;
}

export const researchStatuses: Record<string, string> = {
  open: '待推进', paused: '已暂停', closed: '已取消', awaiting_acceptance: '待验收', completed: '已完成',
};

/** 对历史长目标标题做前端展示收短，完整目标保留在研发目标正文与悬停提示中。 */
export function displayResearchTitle(raw: string | null | undefined, maxLen = 40): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  for (const sep of ['。', '；', '？', '！', '. ', '; ']) {
    const idx = clean.indexOf(sep);
    if (idx >= 10 && idx <= maxLen + 6) return clean.slice(0, idx).trim();
  }
  return clean.slice(0, maxLen - 1).replace(/[，,、：:（(]+$/, '') + '…';
}

export const researchApi = (id: string) => `/api/research-tasks/${encodeURIComponent(id)}`;
export const researchPath = (id: string) => `/research/${encodeURIComponent(id)}`;
export const researchExport = (task: string, branch: string, commit?: string) =>
  `${researchApi(task)}/branches/${encodeURIComponent(branch)}/export` +
  (commit ? `?commit_id=${encodeURIComponent(commit)}` : '');
export const revisionSuffix = (branch: string) =>
  `/branches/${encodeURIComponent(branch)}/revisions`;

type ConversationBinding = {
  mode: 'new' | 'existing';
  branch_id?: string;
  conversation_id?: string;
  title?: string;
};

export function bindResearchConversation(task: ResearchTask, operationId: string, options: ConversationBinding, signal?:AbortSignal) {
  return send<ResearchConversationResult>(researchApi(task.id) + '/conversation/bind',
    { ...options, operation_id: operationId, expected_control_version: task.control_version }, 'POST', signal);
}

export function activateResearchConversation(task: ResearchTask, operationId: string, branchId: string, conversationId: string) {
  return send<ResearchConversationResult>(researchApi(task.id) + '/conversation/activate',
    { operation_id: operationId, expected_control_version: task.control_version, branch_id: branchId, conversation_id: conversationId });
}

export function renameResearchBranch(taskId: string, branchId: string, operationId: string, name: string) {
  return send<{ id: string; name: string }>(
    `${researchApi(taskId)}/branches/${encodeURIComponent(branchId)}`,
    { operation_id: operationId, name },
    'PATCH',
  );
}
