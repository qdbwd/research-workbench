import { useEffect, useRef, useState } from 'react';
import { api, ApiError, messageOf, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';

export const root = '/api/compute-assets';
export const queue = '/api/downloads';
export const policy = queue + '/settings';
export const categories = { dataset: '数据集', model: '模型权重', package: '其他数据包' };
export const providers = {
  huggingface: 'HuggingFace',
  modelscope: 'ModelScope',
  direct_url: '公开直链',
};
export const statuses = {
  awaiting_approval: '待审批',
  queued: '排队中',
  downloading: '下载中',
  verifying: '校验中',
  completed: '已完成',
  cancelled: '已取消',
  failed: '已失败',
  rejected: '已驳回',
};
export type Category = keyof typeof categories;
export type Asset = {
  id: string;
  name: string;
  content_sha256: string;
  status: 'ready' | 'evicted';
  category: Category;
  storage_kind: string;
  byte_size: number;
  file_count: number;
  tags: string[];
  notes: string;
  origin_type: 'upload' | 'experiment' | keyof typeof providers;
  origin_uri: string | null;
  origin_ref: string | null;
  created_at: string;
  evicted_at: string | null;
};
export type Detail = Asset & {
  storage_relpath: string | null;
  manifest_relpath: string | null;
  can_redownload: boolean;
  history_reference_count: number;
  active_usages: { label?: string }[];
  preview_json: {
    columns?: string[];
    rows?: (unknown[] | Record<string, unknown>)[];
    row_count?: number;
    files?: { path: string; size: number }[];
    truncated?: boolean;
    sample_unavailable?: boolean;
    filename?: string;
  };
};
export type Quota = {
  used_bytes: number;
  reserved_bytes: number;
  vault_quota_bytes: number;
  available_bytes: number;
};
export type Inventory = { items: Asset[]; total: number; quota: Quota };
export type Settings = {
  allowed_domains: string[];
  hf_mirror_url: string | null;
  auto_approve_max_bytes: number;
  vault_quota_bytes: number;
  downloads_enabled: boolean;
  revision: number;
};
export type Job = {
  id: string;
  status: keyof typeof statuses;
  target_domain: 'reading_source' | 'compute_asset';
  asset_category: Category | null;
  provider: keyof typeof providers;
  uri: string;
  display_name: string;
  revision: string | null;
  allow_patterns: string[];
  notes: string;
  operation_id: string | null;
  requested_by: string;
  conversation_id: string | null;
  research_task_id: string | null;
  preflight_json: { files?: { path: string; size: number | null }[] };
  estimated_bytes: number | null;
  downloaded_bytes: number;
  speed_bps: number;
  result_source_id: string | null;
  result_asset_id: string | null;
  redownload_asset_id: string | null;
  rejection_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  digest_changed: boolean;
};
type Jobs = { items: Job[]; pending_approval_count: number; active_count: number };
export const active = (j: Job) => ['queued', 'downloading', 'verifying'].includes(j.status);
export const ongoing = (j: Job) => active(j) || j.status === 'awaiting_approval';
export const split = (s: string) =>
  s
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
export const MB = 1024 ** 2,
  GB = 1024 ** 3;
export function bytes(n?: number | null) {
  if (n == null) return '大小未知';
  return n >= GB
    ? (n / GB).toFixed(2) + ' GB'
    : n >= MB
      ? (n / MB).toFixed(1) + ' MB'
      : n >= 1024
        ? (n / 1024).toFixed(1) + ' KB'
        : n + ' B';
}

const errors: Record<string, string> = {
  downloads_disabled: '在线下载总闸已关闭',
  domain_not_allowed: '来源域名不在白名单内或不是公开地址',
  asset_already_exists: '已有同源资产，请直接复用',
  asset_in_use: '资产正在被实验或重拉任务占用，结束或取消后再操作',
  asset_has_history_references: '发现历史实验引用，请再次确认',
  quota_exceeded: '磁盘配额不足，请清理闲置文件或调高配额',
  revision_conflict: '其他窗口已更新策略，请重新加载最新配置',
  operation_conflict: '操作编号与已有请求冲突，请核对下载队列和请求内容',
  preflight_failed: '下载预检失败，请核对来源地址、版本和文件范围',
  invalid_status: '任务状态已变化，请核对最新状态',
  invalid_repository: '请核对仓库地址和版本',
  invalid_domain: '白名单只接受纯域名',
  invalid_mirror: '请核对镜像源地址',
  unsafe_archive: '压缩包结构不安全，无法入库',
  unsafe_path: '文件名或路径不符合要求',
  empty_selection: '没有匹配的文件',
  worker_restarted: '后台服务已重启，请手动重试',
  unsupported_source: '阅读材料仅支持 PDF 或 TXT 直链',
  upload_not_active: '上传已中止或过期，请重新选择文件',
  asset_already_evicted: '本地文件已经清理',
};
export const downloadErrorLabel = (code: string | null) => errors[code ?? ''] ?? '下载未完成，请检查来源和存储空间。';
export function explain(e: unknown) {
  if (!(e instanceof ApiError)) return messageOf(e);
  const fallback: Record<number, string> = {
    403: '来源或操作未获许可',
    404: '记录已移除',
    409: '当前状态不允许此操作',
    413: '文件或分片超过上传上限',
    422: '请核对输入内容、文件格式与来源地址',
    429: e.retryAfterSeconds
      ? '请求过于频繁，请在 ' + e.retryAfterSeconds + ' 秒后重试'
      : '请求过于频繁，请稍后重试',
  };
  return errors[e.code ?? ''] ?? fallback[e.status] ?? '操作未完成，请刷新状态后再试。';
}

// 写入只允许一次在途，卸载后不再导航或回填。服务端可能已接受请求，重新进入时以列表为准。
export function useAction() {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => pending.current?.abort(), []);
  async function run<T>(
    work: (signal: AbortSignal) => Promise<T>,
    done: (value: T) => void,
    failed?: (e: unknown) => void,
  ) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setBusy(true);
    try {
      const value = await work(controller.signal);
      if (!controller.signal.aborted) done(value);
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(explain(e));
        failed?.(e);
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

// 同一点击只发起一次详情请求。等待挂载确认，避免 StrictMode 试挂载也启动网络传输。
export function useAssetDetail(path: string, revision: number) {
  const [mountedPath, setPath] = useState('');
  useEffect(() => setPath(path), [path]);
  const detail = useResource<Detail>(mountedPath === path ? path : null, revision);
  return { ...detail, error: detail.apiError ? explain(detail.apiError) : detail.error };
}

// 配额没有分类汇总。只翻列表页，绝不为统计逐条取详情。
async function inventory(signal: AbortSignal) {
  const first = await api<Inventory>(root + '?limit=100', { signal });
  const items = [...first.items];
  while (items.length < first.total && !signal.aborted) {
    const page = await api<Inventory>(root + '?limit=100&offset=' + items.length, { signal });
    if (!page.items.length) break;
    items.push(...page.items);
  }
  return { ...first, items: [...new Map(items.map((a) => [a.id, a])).values()] };
}

async function downloads(signal: AbortSignal) {
  const page = await api<Jobs>(queue + '?limit=100', { signal });
  const items = page.items ?? [];
  // 下载接口无 offset。若旧待办被终态顶出最近 100 条，再按状态补齐可操作项。
  if (items.filter(ongoing).length < page.active_count + page.pending_approval_count) {
    const groups = await Promise.all(
      ['awaiting_approval', 'queued', 'downloading', 'verifying'].map((status) =>
        api<Jobs>(queue + '?limit=100&status=' + status, { signal }),
      ),
    );
    return {
      ...page,
      items: [
        ...new Map([...items, ...groups.flatMap((g) => g.items)].map((j) => [j.id, j])).values(),
      ].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    };
  }
  return { ...page, items };
}

function useList<T>(read: (s: AbortSignal) => Promise<T>, key: string, enabled: boolean) {
  const [state, set] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    set((prev) => ({ ...prev, loading: true }));
    read(c.signal).then(
      (data) => {
        if (!c.signal.aborted) set({ data, loading: false });
      },
      (e) => {
        if (!c.signal.aborted) set((prev) => ({ ...prev, error: explain(e), loading: false }));
      },
    );
    return () => c.abort();
  }, [key, read, enabled]);
  return state;
}

export function useDownloads(enabled: boolean, revision = '', conversationId?: string) {
  const { version, refresh } = useWorkspace();
  const [tick, bump] = useState(0);
  const [visible, show] = useState(document.visibilityState !== 'hidden');
  const [cycle, next] = useState(0);
  const key = [version, revision, tick].join(':');
  const list = useList(downloads, key + ':' + cycle, enabled && visible);
  const items = list.data?.items ?? [];
  const jobs = conversationId
    ? items.filter((j) => j.conversation_id === conversationId && ongoing(j))
    : items;
  const poll = jobs.some(ongoing);
  const last = useRef<Job[]>([]);
  const [change, update] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    function visibility() {
      show(document.visibilityState !== 'hidden');
    }
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [enabled]);
  useEffect(() => {
    if (!enabled || !visible || !poll || list.loading) return;
    const timer = window.setTimeout(() => next((v) => v + 1), 3000);
    return () => clearTimeout(timer);
  }, [enabled, visible, poll, list.loading, list.data, list.error]);
  useEffect(() => {
    if (!list.data) return;
    const rows = list.data.items;
    const previous = last.current;
    last.current = rows.filter(ongoing);
    if (!previous.length) return;
    const changed = previous.filter(
      (old) => !rows.some((j) => j.id === old.id && j.status === old.status),
    );
    if (changed.length) update((x) => x + 1);
    if (changed.some((old) => rows.some((j) => j.id === old.id && j.status === 'completed')))
      refresh();
  }, [list.data, refresh]);
  const resources = enabled && (!conversationId || poll);
  const config = useResource<Settings>(resources ? policy : null, key);
  const settings = { ...config, error: config.apiError ? explain(config.apiError) : config.error };
  const vault = useList(inventory, key + ':' + change, resources && !conversationId);
  const small = useResource<Inventory>(
    resources && conversationId ? root + '?limit=1' : null,
    key + ':' + change,
  );
  const quota = conversationId ? small.data?.quota : vault.data?.quota;
  const full = !!quota && (quota.available_bytes <= 0 || quota.vault_quota_bytes <= 0);
  const offline = settings.data?.downloads_enabled === false;
  const quotaError = vault.error || (small.apiError ? explain(small.apiError) : small.error);
  const resourceError = settings.error || quotaError;
  const checking = !offline && !full && !resourceError && (!settings.data || !quota);
  const uploadReason = quotaError
    ? '无法取得最新磁盘配额，暂不可上传'
    : full
      ? '磁盘配额不足，暂不可上传'
      : !quota
        ? '正在检查磁盘配额'
        : '';
  const reason = offline
    ? '离线模式（下载总闸关闭）'
    : full
      ? '磁盘配额已满，请先清理闲置文件'
      : checking
        ? '正在检查下载策略与配额'
        : resourceError || !settings.data?.downloads_enabled
          ? '未能取得有效的下载策略或配额'
          : '';
  function reload() {
    bump((v) => v + 1);
  }
  function changed() {
    reload();
    refresh();
  }
  return {
    jobs,
    list,
    settings,
    vault,
    quota,
    full,
    offline,
    checking,
    uploadReason,
    reason,
    changed,
    reload,
    error: list.error || resourceError,
  };
}
export type Downloads = ReturnType<typeof useDownloads>;
