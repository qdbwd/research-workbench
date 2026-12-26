import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, send } from '../../shared/api/api';
import { researchApi, researchPath } from './api';
import { seriesPath, useExperimentUpdates, type Attempt, type Series } from './experimentApi';
import { operationKey, runtimeErrorMessage } from './runtimeContract';

export type Agent = 'antigravity' | 'codex';
export const agents: Agent[] = ['antigravity', 'codex'];
export const agentLabel = (a?: string | null) =>
  a === 'antigravity' ? 'Antigravity' : a === 'codex' ? 'Codex' : '外部工具';
export const roleLabel = (role: string) => (role === 'verifier' ? '评测裁判区' : '候选实验区');
type Brief = {
  id: string;
  task_id: string;
  series_id: string;
  branch_id: string;
  repo_role: 'verifier' | 'candidate';
  agent_kind: Agent;
  status: string;
};
export type Bridge = {
  id: string;
  label: string;
  status: string;
  token_prefix: string;
  default_agent: Agent;
  default_timeout_seconds: number;
  max_auto_clarify_rounds: number;
  max_concurrent_acp: number;
  host_name: string | null;
  workspace_root_hint: string | null;
  revision: number;
  online: boolean;
  capabilities: {
    agents?: Partial<Record<Agent, { available: boolean; version?: string | null }>>;
    auto_approve?: boolean;
  };
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};
export type BridgeStatus = {
  configured: boolean;
  bridge: Bridge | null;
  active_delegations: Brief[];
  active_acp_count: number;
  feature_enabled: boolean;
};
export type PairResult = { bridge: Bridge; pairing_token: string; bridge_command_hint: string };
type Option = { kind: string; optionId: string; name: string };
export type Delegation = Brief & {
  bridge_id: string | null;
  agent_model: string | null;
  origin: string;
  propose_run_id: string | null;
  source_revision_id: string;
  source_control_version: number;
  parent_experiment_id: string | null;
  base_commit_sha: string | null;
  result_commit_sha: string | null;
  result_summary: string | null;
  result_files_manifest: { path: string }[];
  preflight_status: string | null;
  preflight_error: string | null;
  applied_experiment_id: string | null;
  goal: string;
  timeout_seconds: number;
  max_auto_clarify_rounds: number;
  used_auto_clarify_rounds: number;
  acp_session_id: string | null;
  workspace_path_hint: string | null;
  pending_permission: { id: string | number; options: Option[]; title: string } | null;
  stop_reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};
export type Question = {
  id: string;
  delegation_id: string;
  round_no: number;
  question: string;
  context_hint: string | null;
  routing: string;
  status: string;
  responder: string | null;
  answer: string | null;
  answer_evidence: unknown[];
  created_at: string;
  answered_at: string | null;
};
export type JobDetail = { delegation: Delegation; clarifications: Question[] };
export type Action =
  'approve' | 'reject' | 'cancel' | 'steer' | 'apply_verifier' | 'submit_experiment' | 'discard';
type Commands = {
  pair: [{ label: string }, PairResult];
  settings: [
    Partial<
      Pick<
        Bridge,
        | 'label'
        | 'default_agent'
        | 'default_timeout_seconds'
        | 'max_auto_clarify_rounds'
        | 'max_concurrent_acp'
      >
    > & { expected_revision: number },
    Bridge,
  ];
  revoke: [{ expected_revision: number }, BridgeStatus];
  create: [
    Pick<Delegation, 'repo_role' | 'agent_kind' | 'goal'> &
      Partial<
        Pick<
          Delegation,
          'agent_model' | 'parent_experiment_id' | 'timeout_seconds' | 'max_auto_clarify_rounds'
        >
      > & { expected_control_version: number },
    JobDetail,
  ];
  action: [
    { action: Action; message?: string; hypothesis_delta?: string; expected_control_version?: number },
    { delegation: Delegation; experiment: Attempt | null; series: Series | null },
  ];
  permission: [{ decision: 'allow' | 'deny'; option_id?: string }, Delegation];
  answer: [{ answer: string }, Question];
};
export const bridgeUrl = '/api/coding-bridge';
export const delegationPath = (d: Brief) =>
  researchApi(d.task_id) + '/coding-delegations/' + encodeURIComponent(d.id);
export const listPath = (task: string, series: string) =>
  seriesPath(task, series) + '/coding-delegations';
export const experimentUrl = (d: Brief) =>
  researchPath(d.task_id) +
  '?' +
  new URLSearchParams({ tab: 'experiments', branch: d.branch_id, series: d.series_id });
export const statusText: Record<string, string> = {
  awaiting_approval: '待批准委派',
  preparing: '准备隔离目录',
  running: '编码中',
  awaiting_user_clarification: '待你拍板',
  awaiting_permission: '待确认本机动作',
  collecting: '收卷准入中',
  completed: '已交卷',
  cancelled: '已手动停止',
  interrupted: '已断连中断',
  failed: '编码失败',
  timed_out: '编码超时',
  discarded: '已作废',
};
export const active = (d: Brief) =>
  ['preparing', 'running', 'awaiting_user_clarification', 'awaiting_permission', 'collecting'].includes(
    d.status,
  );
export const canSteer = (d: Delegation) => d.status === 'running' && !!d.acp_session_id;
export const available = (b: Bridge, a: Agent) => b.capabilities?.agents?.[a]?.available === true;
export const preferred = (b: Bridge) =>
  available(b, b.default_agent)
    ? b.default_agent
    : (agents.find((a) => available(b, a)) ?? b.default_agent);
export function blocked(s?: BridgeStatus | null, agent?: Agent) {
  const b = s?.bridge;
  if (s?.feature_enabled !== true) return '本机编码连接器暂不可用。';
  if (!b) return '尚未配对本机编码连接器，请先生成配对凭证。';
  if (!b.online)
    return b.status === 'pairing'
      ? '本机编码连接器尚未上线，请在本机终端完成首次连接。'
      : '本机编码连接器当前离线，请检查本机连接程序后再试。';
  if (!(agent ? [agent] : agents).some((a) => available(b, a)))
    return '本机编程工具尚未就绪，请检查安装状态。';
  if (s.active_acp_count >= b.max_concurrent_acp)
    return '本机同时编码会话数已达上限（' + s.active_acp_count + ' / ' + b.max_concurrent_acp + '）。';
  return '';
}
export function permissionOption(options: Option[], decision: 'allow' | 'deny') {
  const prefix = decision === 'allow' ? 'allow' : 'reject';
  return ['once', 'always']
    .map((k) => options.find((v) => v.kind === prefix + '_' + k && v.optionId?.trim()))
    .find(Boolean);
}
// 只在本次操作期间保留指纹。同参网络重试复用，成功后再次发送同一句指示也是新操作。
export function useCodingWrite(
  refresh: () => void,
  { bridgeId, onConflict }: { bridgeId?: string; onConflict?: () => void } = {},
) {
  const key = useRef<{ signature: string; id: string } | null>(null),
    pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => () => pending.current?.abort(), []);
  async function write<K extends keyof Commands>(kind: K, path: string, body: Commands[K][0]) {
    if (pending.current) return;
    const ctl = new AbortController();
    pending.current = ctl;
    setBusy(true);
    setError('');
    const method = kind === 'settings' ? 'PATCH' : 'POST',
      url = kind === 'create' ? path : path + '/' + kind;
    try {
      // 重新配对后 revision 会从头开始。管理操作在发出前再核对连接器身份。
      if (bridgeId) {
        const current = await api<BridgeStatus>(bridgeUrl, { signal: ctl.signal });
        if (ctl.signal.aborted) return;
        if (!current.feature_enabled || current.bridge?.id !== bridgeId)
          throw new Error('连接器已更换或停用，请关闭窗口后重新核对。');
      }
      const operation_id = operationKey(key, JSON.stringify([method, url, body]));
      const result = await send<Commands[K][1]>(url, { ...body, operation_id }, method, ctl.signal);
      if (ctl.signal.aborted) return;
      key.current = null;
      refresh();
      return result;
    } catch (e) {
      if (!ctl.signal.aborted) {
        setError(runtimeErrorMessage(e));
        if (e instanceof ApiError && e.status === 409) onConflict?.();
        refresh();
      }
    } finally {
      if (!ctl.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return { write, busy, error };
}
type Snapshot = {
  status?: BridgeStatus;
  items: Delegation[];
  details: JobDetail[];
  handoffs?: Delegation[];
  error?: string;
};
type SeriesState = Pick<Series, 'status' | 'verifier_commit_sha'>;
function newScan() {
  return {
    time: 0,
    pending: [] as string[],
    dirty: new Set<string>(),
    states: new Map<string, SeriesState>(),
  };
}
// 后端按创建时间倒序返回。仅检查每个系列的首条，不能从历史中捞回已被取代的交卷。
function pendingHandoffs(items: Delegation[], states: Map<string, SeriesState>) {
  const seen = new Set<string>();
  return items.filter((d) => {
    if (seen.has(d.series_id)) return false;
    seen.add(d.series_id);
    const s = states.get(d.series_id);
    if (!s || d.status !== 'completed' || d.preflight_status !== 'passed' || !d.result_commit_sha)
      return false;
    return d.repo_role === 'candidate'
      ? s.status === 'locked' && !d.applied_experiment_id
      : s.status === 'draft' && s.verifier_commit_sha !== d.result_commit_sha;
  });
}
// 状态接口只列占槽中的委派，待批准必须从系列列表补齐。聊天冷启动按分支查找，
// 后续优先用事件刷新。心跳跟踪在途、待批及待处理交卷，低频全量校正漏掉的提案。
export function useCoding(task: string, branch: string, series?: string) {
  const scope = JSON.stringify([task, branch, series]);
  const [snapshot, setData] = useState<Snapshot & { scope: string }>({ scope, items: [], details: [] });
  // 切换实体的首帧也不能借用旧委派，扫描缓存与快照必须同时失效。
  if (snapshot.scope !== scope) setData({ scope, items: [], details: [] });
  const [tick, bump] = useState(0);
  const scan = useRef(newScan());
  useEffect(() => {
    scan.current = newScan();
  }, [scope]);
  const refresh = useCallback(() => bump((n) => n + 1), []);
  useExperimentUpdates(
    task,
    branch,
    useCallback(
      (e) => {
        if (!series || e.series_id === series) {
          if (!series && e.series_id && e.status !== 'deleted') scan.current.dirty.add(e.series_id);
          if (e.status === 'deleted') scan.current.time = 0;
          refresh();
        }
      },
      [series, refresh],
    ),
  );
  useEffect(() => {
    const ctl = new AbortController(),
      { signal } = ctl;
    let timer: number;
    const cache = scan.current;
    async function read() {
      let status: BridgeStatus | undefined;
      try {
        status = await api<BridgeStatus>(bridgeUrl, { signal });
        if (signal.aborted) return;
        const live =
          status.feature_enabled === true
            ? status.active_delegations.filter((d) => d.task_id === task && d.branch_id === branch)
            : [];
        if (status.feature_enabled !== true || (!series && !status.configured && !live.length)) {
          Object.assign(cache, newScan());
          setData({ scope, status, items: [], details: [] });
          return;
        }
        const liveIds = new Set(live.map((d) => d.series_id));
        let ids = series ? [series] : [...new Set([...cache.dirty, ...cache.pending, ...liveIds])];
        const scanAll = !series && (!cache.time || Date.now() - cache.time >= 60000);
        // 已收卷的委派不再占用连接器槽位，仍需核对系列是否采纳、锁定或归档。
        // 只重查分支概要和关注中的系列，不在每次心跳遍历所有历史委派。
        let states = cache.states;
        if (
          !series &&
          (scanAll || cache.dirty.size || ids.some((id) => !liveIds.has(id) || !states.has(id)))
        ) {
          const list = await api<Series[]>(
            researchApi(task) + '/experiment-series?' + new URLSearchParams({ branch_id: branch }),
            { signal },
          );
          if (signal.aborted) return;
          states = new Map();
          for (const s of list) {
            if (s.branch_id === branch && s.status !== 'archived')
              states.set(s.id, { status: s.status, verifier_commit_sha: s.verifier_commit_sha });
          }
          ids = scanAll ? [...states.keys()] : ids.filter((id) => states.has(id));
        }
        const items: Delegation[] = [];
        for (const id of ids) {
          if (signal.aborted) return;
          const rows = await api<{ items: Delegation[] }>(listPath(task, id), { signal });
          items.push(
            ...rows.items.filter(
              (d) => d.task_id === task && d.branch_id === branch && d.series_id === id,
            ),
          );
        }
        if (signal.aborted) return;
        const details: JobDetail[] = [];
        for (const d of items.filter(active)) {
          if (signal.aborted) return;
          const detail = await api<JobDetail>(delegationPath(d), { signal });
          if (
            detail.delegation.id === d.id &&
            detail.delegation.branch_id === branch &&
            detail.delegation.series_id === d.series_id &&
            detail.delegation.task_id === task
          ) {
            details.push(detail);
            items[items.indexOf(d)] = detail.delegation;
          }
        }
        if (!signal.aborted) {
          if (scanAll) cache.time = Date.now();
          const handoffs = series ? [] : pendingHandoffs(items, states);
          cache.states = states;
          cache.pending = series
            ? []
            : [...items.filter((d) => active(d) || d.status === 'awaiting_approval'), ...handoffs].map(
                (d) => d.series_id,
              );
          cache.dirty.clear();
          setData({ scope, status, items, details, handoffs });
        }
      } catch {
        if (!signal.aborted) {
          cache.time = 0;
          setData((old) => ({
            ...(old.scope === scope ? old : { scope, items: [], details: [] }),
            status: status ?? (old.scope === scope ? old.status : undefined),
            handoffs: [],
            error: '暂时无法读取协同编码状态，请重试。',
          }));
        }
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 5000);
      }
    }
    function poll() {
      if (document.visibilityState !== 'hidden') void read();
      else timer = window.setTimeout(poll, 5000);
    }
    void read();
    return () => {
      ctl.abort();
      window.clearTimeout(timer);
    };
  }, [task, branch, series, scope, tick]);
  return { ...snapshot, refresh };
}
