import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, send } from '../../shared/api/api';
import { operationKey } from '../research/runtimeContract';

export const base = '/api/external-mcp';
export type Limits = {
  default_read_rpm: number;
  default_write_rpm: number;
  audit_retention_days: number;
  audit_max_entries: number;
};
type Settings = Limits & { enabled: boolean; revision: number; updated_at: string };
export type Permissions = {
  allow_draft_write: boolean;
  allow_experiment_submit: boolean;
  require_experiment_approval: boolean;
};
type Create = Permissions & { name: string };
type Overrides = { read_rpm_override: number | null; write_rpm_override: number | null };
export type Client = Create &
  Overrides & {
    id: string;
    status: 'active' | 'paused' | 'revoked';
    token_prefix: string;
    total_calls: number;
    blocked_calls: number;
    last_used_at: string | null;
    revoked_at: string | null;
    revision: number;
    created_at: string;
    updated_at: string;
  };
export type Overview = {
  feature_enabled: boolean;
  settings: Settings;
  clients: Client[];
  endpoint_url: string;
  stats_24h: { total_calls: number; blocked_calls: number; active_clients: number };
};
export type Receipt = {
  client: Client;
  access_token: string;
  snippets: {
    agy_cli: string;
    codex_cli: string;
    mcp_config_json: string;
    bridge_stdio_json: string;
  };
};
export type AuditItem = {
  id: string;
  mode: string;
  client_id: string | null;
  client_label: string;
  delegation_id: string | null;
  tool_name: string;
  target_summary: string;
  outcome: string;
  reason_code: string | null;
  duration_ms: number;
  request_id: string;
  created_at: string;
};
type Revision = { expected_revision: number };
type Change = Revision & Partial<Create & Overrides & { status: 'active' | 'paused' }>;
type Configure = Revision & Partial<Limits & { enabled: boolean }>;

const tools: Record<string, string> = {
  search_knowledge: '检索知识与材料',
  read_knowledge_document: '阅读知识文档',
  read_source_material: '阅读来源材料',
  list_rag_collections: '列出向量知识库',
  list_compute_assets: '列出数据与模型',
  inspect_compute_asset: '查看资产样本',
  list_research_tasks: '列出研发任务',
  get_research_context: '查阅研究上下文',
  list_experiment_series: '列出实验系列',
  get_experiment_series: '查看实验系列与榜单',
  get_experiment_run: '查看实验运行详情',
  read_experiment_logs: '阅读实验运行日志',
  list_runtime_profiles: '查看计算环境档位',
  create_knowledge_draft: '提交待审知识草稿',
  append_research_note: '追加研究笔记/踩坑',
  submit_experiment_candidate: '提交候选实验送评',
  ask_research_workbench: '向工作台请求澄清',
  protocol: '协议握手与能力列表',
  unknown: '未知工具调用',
};

const reasons: Record<string, string> = {
  verifier_locked_forbidden: '防作弊拦截：评测裁判已锁定',
  scope_denied: '作用域拦截：超出当前委派范围',
  permission_denied: '权限不足：未开启对应写入权限',
  rate_limited: '触发调用频率上限',
  disabled: '外部接入服务已关闭',
  invalid_token: '凭证无效',
  inactive: '客户端已暂停或撤销',
  series_not_locked: '实验系列尚未锁定裁判',
  series_status_mismatch: '实验系列状态不匹配',
  experiment_busy: '同系列存在在途实验、委派或自动迭代',
  runtime_profile_unavailable: '所选运行环境暂不可用',
  invalid_runtime_profile: '所选运行环境无效',
  timeout_out_of_profile_range: '超时配置超出所选环境允许范围',
  asset_missing: '挂载资产不存在或已变更',
  asset_evicted: '挂载资产本地文件已清理',
  quota_exceeded: '资产仓剩余配额不足',
  draft_deleted: '原审阅记录已删除',
  operation_conflict: '重复请求参数与原操作冲突',
  invalid_arguments: '参数格式校验未通过',
  internal_error: '服务端处理异常',

  data_conflict: '数据冲突，请核对是否已有同名客户端。',
  token_already_issued: '凭证已签发，明文仅显示一次。如已遗失，请撤销后重新签发。',
  client_limit: '最多可保留 20 个未撤销客户端。',
  revision_conflict: '设置已变化，请重新核对最新配置后再提交。',
  name_mismatch: '请核对客户端名称。',
  invalid_request: '请检查输入内容与填写范围。',
  unavailable: '服务暂时不可用。',
  body_too_large: '请求内容超出大小限制。',
  experiment_unavailable: '当前部署未启用隔离实验执行器',
  experiment_conflict: '实验状态或前提已变化',
  experiment_premise_locked: '实验进行中，研究前提暂不可修改',
  map_unavailable: '研究地图暂不可修改',
  map_conflict: '目标分支或任务状态已变化',
  map_capacity: '研究地图节点数已达上限',
  invalid_asset_mounts: '请检查挂载资产的数量、别名及可见性',
  cursor_stale: '记录已更新，请重新加载。',
};
export const toolLabel = (name: string) =>
  Object.hasOwn(tools, name) ? tools[name] : '外部工具调用';
export const reasonText = (code: string) =>
  Object.hasOwn(reasons, code) ? reasons[code] : '操作已被工作台规则拦截';

function command<T>(method: 'POST' | 'PATCH', path: string, body: object) {
  return {
    method,
    url: base + path,
    body,
    execute: (operation_id: string, signal: AbortSignal) =>
      send<T>(base + path, { ...body, operation_id }, method, signal),
  };
}
export const commands = {
  issue: (body: Create) => command<Receipt>('POST', '/clients', body),
  settings: (body: Configure) => command<Settings>('PATCH', '/settings', body),
  update: (id: string, body: Change) =>
    command<Client>('PATCH', '/clients/' + encodeURIComponent(id), body),
  revoke: (id: string, body: Revision & { confirm_name: string }) =>
    command<Client>('POST', '/clients/' + encodeURIComponent(id) + '/revoke', body),
  clear: () => command<{ deleted_count: number }>('POST', '/audit/clear', {}),
};

// 每个表单独立保留失败请求的指纹。只向调用方返回本次响应，不在请求层缓存签发结果。
export function useMcpWrite(refresh: () => void) {
  const key = useRef<{ signature: string; id: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const clearError = useCallback(() => setError(''), []);
  useEffect(() => () => pending.current?.abort(), []);
  async function run<T>(request: ReturnType<typeof command<T>>): Promise<T | undefined> {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    clearError();
    try {
      const id = operationKey(key, JSON.stringify([request.method, request.url, request.body]));
      const result = await request.execute(id, controller.signal);
      if (controller.signal.aborted) return;
      key.current = null;
      refresh();
      return result;
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 409) refresh();
      setError(
        e instanceof ApiError && e.code ? reasonText(e.code) : '操作未完成，请检查连接后重试。',
      );
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { busy, error, clearError, run };
}
