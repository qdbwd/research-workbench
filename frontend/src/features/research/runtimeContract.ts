import { createContext, useContext } from 'react';
import { ApiError, messageOf } from '../../shared/api/api';
import { categories } from '../sources/assets';

export type Availability =
  'ready' | 'image_missing' | 'disabled' | 'gpu_unavailable' | 'provisioner_offline' | 'unknown';
export type Mode = 'cpu-lite' | 'same-profile';
export type Profile = {
  id: string;
  display_name: string;
  description: string;
  runner_kind: string;
  pool: string;
  gpu: boolean;
  memory_mb: number;
  cpu_cores: number;
  default_timeout_seconds: number;
  min_timeout_seconds: number;
  max_timeout_seconds: number;
  max_output_mb: number;
  supports_export: boolean;
  installed_packages: string[];
  prompt_hints: string;
  availability: Availability;
  unavailable_reason: string | null;
  image_digest: string | null;
};
export type Catalog = {
  provisioner_enabled: boolean;
  provisioner_ok: boolean;
  checked_at: string | null;
  stale: boolean;
  gpu: {
    available: boolean;
    name: string | null;
    compute_cap: string | null;
    driver_version: string | null;
    total_vram_mib: number | null;
    free_vram_mib: number | null;
    tei_active: boolean;
    low_vram_warning: boolean;
    warning_message: string | null;
  };
  pools: Record<string, { capacity: number; running: number; queued: number }>;
  profiles: Profile[];
};
export type ReadinessRuntimes = {
  provisioner_enabled: boolean;
  provisioner_ok: boolean;
  stale: boolean;
  ready_profile_ids: string[];
  gpu_available: boolean;
  gpu_name: string | null;
  free_vram_mib: number | null;
  total_vram_mib: number | null;
  tei_active: boolean;
  low_vram_warning: boolean;
  active_gpu_jobs: number;
  queued_gpu_jobs: number;
};
export type MountInput = {
  asset_id: string;
  alias: string;
  visibility: 'shared' | 'verifier_only';
};
export type Mount = MountInput & {
  asset_name_snapshot: string;
  asset_category: string;
  storage_kind: string;
  asset_sha256: string;
  current_status: 'ready' | 'evicted' | 'deleted' | 'missing';
  current_size_bytes: number | null;
};
export type Helper = { path: string; size_bytes: number; sha256: string };
export type SavedExport = {
  bytes: number;
  file_count: number;
  sample_paths: string[];
  expires_at: string | null;
  exported_asset_id: string | null;
  can_promote: boolean;
  promoted_by: 'user' | 'agent' | null;
};
export type Stage = 'queued' | 'stage1' | 'stage2' | 'settling' | 'done';
export type LogChunk = {
  experiment_id: string;
  stage: 'stage1' | 'stage2' | 'all';
  offset: number;
  next_offset: number;
  total_bytes: number;
  eof: boolean;
  truncated: boolean;
  execution_stage: string | null;
  text: string;
};
export const CatalogContext = createContext<Catalog | null>(null);
export const useCatalog = () => useContext(CatalogContext);
const fallbackNames: Record<string, string> = {
  'cpu-lite': '轻量 Python（快速内置）',
  'cpu-science': '科学计算 CPU（大内存）',
  'gpu-pytorch': 'GPU 深度学习（PyTorch CUDA）',
  'gpu-vllm': 'GPU 大模型推理与评测（vLLM）',
};
export const profileName = (catalog: Catalog | null, id?: string) =>
  catalog?.profiles?.find((x) => x.id === id)?.display_name ??
  fallbackNames[id ?? 'cpu-lite'] ??
  '历史运行环境';
export const modeName = (mode?: string) =>
  mode === 'same-profile' ? '与阶段 1 使用同一环境' : '轻量环境独立评测';
export const states: Record<Availability, string> = {
  ready: '就绪',
  image_missing: '镜像未构建',
  disabled: '未启用',
  gpu_unavailable: '显卡不可用',
  provisioner_offline: '编排服务离线',
  unknown: '状态待确认',
};
export const categories52: Record<string, string> = { ...categories, artifact: categories.package };
export const stages: Record<Stage, string> = {
  queued: '等待执行',
  stage1: '阶段 1 · 候选脚本运行中',
  stage2: '阶段 2 · 裁判评测中',
  settling: '正在整理结果',
  done: '运行结束',
};
export const failures: Record<string, string> = {
  gpu_oom: '显卡显存不足',
  ram_oom: '容器内存不足',
  disk_quota_exceeded: '单轮磁盘产出超限',
  timeout: '运行超时已安全终止',
  cancelled: '运行已取消',
  infra_error: '运行环境异常',
  runtime_error: '脚本运行报错',
};
export const mountsInput = (items: MountInput[] = []) =>
  items.map(({ asset_id, alias, visibility }) => ({ asset_id, alias, visibility }));
// 只在表单本地携带内容指纹；提交仍由 mountsInput 生成三个白名单字段。
export type CheckedMount = MountInput & { storage_kind?: string; content_sha256?: string };
export function mountProblem(values: CheckedMount[]) {
  if (values.length > 16) return '最多挂载 16 项资产。';
  const aliases = new Set<string>(),
    sides = new Map<string, string>(),
    contentSides = new Map<string, string>();
  for (const m of values) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(m.alias))
      return '别名须以字母或数字开头，最多 64 位，仅可使用英文字母、数字、点、下划线和短横线。';
    if (m.alias.includes('..')) return '挂载别名不能包含连续的两个点。';
    if (aliases.has(m.alias)) return '挂载别名不能重复。';
    if (sides.has(m.asset_id) && sides.get(m.asset_id) !== m.visibility)
      return '同一资产不能同时作为公开输入和仅裁判可见输入。';
    if (m.storage_kind && m.content_sha256) {
      const key = JSON.stringify([m.storage_kind, m.content_sha256]);
      if (contentSides.has(key) && contentSides.get(key) !== m.visibility)
        return '相同内容不能同时作为公开输入和仅裁判可见输入。';
      contentSides.set(key, m.visibility);
    }
    aliases.add(m.alias);
    sides.set(m.asset_id, m.visibility);
  }
  return '';
}
const runtimeErrors: Readonly<Record<string, string>> = {
  asset_evicted: '资产的本地文件已清理，请先在资产仓重新下载。',
  asset_missing: '挂载资产不存在或内容已变更，请移除或重新选择。',
  invalid_asset_mounts: '请检查挂载项的数量、别名及可见性。',
  runtime_profile_unavailable: '所选运行环境暂不可用，请刷新并选择就绪环境。',
  invalid_runtime_profile: '所选运行环境无效，请重新选择。',
  timeout_out_of_profile_range: '单轮超时超出当前环境的允许范围，请调整后重试。',
  already_promoted: '本轮产出已保存，请到数据与模型资产仓查看。',
  export_expired: '暂存产出已过期，不能再保存到资产仓。',
  export_not_available: '本轮产出目前无法保存，请检查实验是否已完成。',
  quota_exceeded: '资产仓剩余配额不足，请先清理闲置文件或调整配额。',
  bridge_already_configured: '已有本机连接器。若遗失凭证，请撤销后重新配对。',
  revision_conflict: '设置或研发前提已变化，请重新核对后再试。',
  delegation_in_flight: '请先停止进行中的外部协同编码。',
  bridge_offline: '本机编码连接器尚未上线。',
  agent_unavailable: '所选本机编程工具当前不可用。',
  series_delegation_busy: '本系列已有进行中的协同编码。',
  acp_concurrency_limit_reached: '同时编码会话数已达上限，请稍后重试。',
  series_status_mismatch: '系列状态已变化，请核对裁判是否锁定。',
  experiment_busy: '请先处理在途实验或停止自动迭代。',
  preflight_required: '仅可采纳已通过安全准入的对应版本。',
  already_applied: '该版本已送评或作废。',
  invalid_transition: '编码状态已变化，请核对后再操作。',
  permission_not_pending: '该本机动作已无需确认。',
  already_answered: '提问已结束，请查看澄清记录。',
  auto_promote_limit_reached: '本系列已达到自动保存上限，请检查已保存的资产。',
  operation_conflict: '本次请求与已有操作发生冲突，请刷新状态后重试。',
};

// 资产接口不返回 detail；表单校验则可能返回一组字段描述，两者都不直接展示后台代码。
export function runtimeErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) return error.message;
    return '操作未完成，请检查连接后重试。';
  }
  if (error.code && Object.hasOwn(runtimeErrors, error.code)) return runtimeErrors[error.code];
  if (error.status === 422 && error.message.trimStart().startsWith('['))
    return '提交内容未通过检查，请核对各项的长度、格式与数值。';
  return /[\u3400-\u9fff]/u.test(error.message)
    ? messageOf(error)
    : '操作未完成，请刷新状态后重试。';
}
export function operationKey(
  ref: { current: { signature: string; id: string } | null },
  signature: string,
) {
  if (ref.current?.signature !== signature) ref.current = { signature, id: crypto.randomUUID() };
  return ref.current.id;
}
