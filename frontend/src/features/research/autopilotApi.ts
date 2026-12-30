import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { researchApi } from './api';

export type Profile = 'standard' | 'extended' | 'off';
export type CodingAgent = 'codex' | 'antigravity';
export type PlanNode = { question: string; criteria: string; parent_index?: number | null };
export type Decision = {
  id: string;
  category: string;
  title: string;
  detail?: string;
  node_id?: string | null;
  ref_id?: string | null;
  suggested_options?: string[];
};
export type Evaluation = {
  id: string;
  round_no: number;
  status: string;
  plan_version: number;
  evaluator_run_id: string | null;
  delivery_id: string | null;
  verdict_json: unknown;
  created_at: string;
  completed_at: string | null;
};
export type Session = {
  id: string;
  mode: string;
  status: string;
  segment_index: number;
  current_run_id: string | null;
  total_model_steps: number;
  steps_since_checkpoint: number;
  checkpoint_profile: Profile;
  auto_external_coding: boolean;
  external_agent: CodingAgent;
  pending_decisions: Decision[];
  waiting_async_refs: { kind: string; id: string; series_id: string }[];
  async_ledger: { kind: string; ref_id: string; title: string; created_at: string }[];
  stop_reason: string | null;
  eval_rejection_count: number;
  revision: number;
};
export type Pilot = {
  plan_status: string;
  plan_version: number;
  plan_md_present: boolean;
  plan_meta: Record<string, unknown>;
  active_session: Session | null;
  required_progress: { done: number; total: number; blocked: number };
  recent_evaluations: Evaluation[];
  feature_enabled: boolean;
};
export type Settings = {
  revision: number;
  checkpoint_profile: Profile;
  checkpoint_steps_map: Record<Profile, number | null>;
  hard_step_cap: number;
  max_eval_rejections: number;
  default_auto_external_coding: boolean;
  default_external_agent: CodingAgent;
  verifier_precheck_enabled: boolean;
  updated_at: string;
};
export type SettingsPatch = Pick<
  Settings,
  | 'checkpoint_profile'
  | 'max_eval_rejections'
  | 'default_auto_external_coding'
  | 'default_external_agent'
  | 'verifier_precheck_enabled'
>;
export type Precheck = {
  status: 'completed' | 'skipped_offline' | 'disabled' | 'failed';
  verifier_sha256: string;
  risk_level: 'low' | 'medium' | 'high' | 'unknown';
  summary: string;
  findings: string[];
  checked_at: string;
  model_step_id: string | null;
};
export type Action =
  'start' | 'resume' | 'pause' | 'stop' | 'switch_step' | 'skip_plan' | 'takeover_auto_loop';
export type Resolution = 'resolved' | 'defer_optional' | 'mark_external_limit' | 'dismiss';
type Options = {
  checkpoint_profile?: Profile;
  auto_external_coding?: boolean;
  external_agent?: CodingAgent;
};
const branchQuery = (branch: string) => '?' + new URLSearchParams({ branch_id: branch });
export const pilotPath = (task: string, branch: string) =>
  researchApi(task) + '/autopilot' + branchQuery(branch);
export const evalPath = (task: string, branch: string) =>
  researchApi(task) + '/evaluations' + branchQuery(branch) + '&limit=50';
export const executionSettingsUrl = '/api/research-execution/settings';
export const fetchAutopilot = (t: string, b: string, signal: AbortSignal) =>
  api<Pilot>(pilotPath(t, b), { signal });
export const fetchEvaluations = (t: string, b: string, signal: AbortSignal) =>
  api<Evaluation[]>(evalPath(t, b), { signal });
export const fetchExecutionSettings = (signal: AbortSignal) =>
  api<Settings>(executionSettingsUrl, { signal });
export const controlAutopilot = (
  t: string,
  body: Options & {
    operation_id: string;
    action: Action;
    branch_id: string;
    expected_control_version: number;
    guidance?: string;
  },
  sig: AbortSignal,
) => send<Pilot>(researchApi(t) + '/autopilot/control', body, 'POST', sig);
export const resolveAutopilotDecision = (
  t: string,
  id: string,
  body: { operation_id: string; expected_revision: number; resolution: Resolution; note?: string },
  sig: AbortSignal,
) =>
  send<Pilot>(
    researchApi(t) + '/autopilot/decisions/' + encodeURIComponent(id) + '/resolve',
    body,
    'POST',
    sig,
  );
export const patchExecutionSettings = (
  body: SettingsPatch & { operation_id: string; expected_revision: number },
  sig: AbortSignal,
) => send<Settings>(executionSettingsUrl, body, 'PATCH', sig);
export const precheckVerifier = (
  t: string,
  id: string,
  body: { operation_id: string; force: boolean },
  sig: AbortSignal,
) =>
  send<Precheck>(
    researchApi(t) + '/experiment-series/' + encodeURIComponent(id) + '/precheck-verifier',
    body,
    'POST',
    sig,
  );
type Update = {
  task_id: string;
  branch_id: string;
  session_id: string | null;
  status: string;
  revision: number;
};
const eventName = 'workbench:autopilot';
export const isAutopilotUpdate = (kind: string) => kind === 'research_autopilot_updated';
export function isAutopilotEvent(input: unknown): input is Update {
  if (!input || typeof input !== 'object') return false;
  const e = input as Partial<Update>;
  return (
    typeof e.task_id === 'string' &&
    typeof e.branch_id === 'string' &&
    (e.session_id === null || typeof e.session_id === 'string') &&
    typeof e.status === 'string' &&
    Number.isInteger(e.revision)
  );
}
export function publishAutopilot(data: Update) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: data }));
  if (typeof BroadcastChannel !== 'undefined') {
    const bus = new BroadcastChannel(eventName);
    bus.postMessage(data);
    bus.close();
  }
}
export function useAutopilotUpdates(t?: string, b?: string, update?: () => void) {
  useEffect(() => {
    if (!t || !b || !update) return;
    const seen = new Set<string>();
    const accept = (e: unknown) => {
      if (!isAutopilotEvent(e) || e.task_id !== t || e.branch_id !== b) return;
      const k = JSON.stringify([e.session_id, e.revision, e.status]);
      if (e.session_id && seen.has(k)) return;
      if (seen.size > 100) seen.clear();
      seen.add(k);
      update();
    };
    const listener = (e: Event) => accept((e as CustomEvent).detail);
    const bus = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(eventName);
    if (bus) bus.onmessage = (e) => accept(e.data);
    window.addEventListener(eventName, listener);
    return () => {
      window.removeEventListener(eventName, listener);
      bus?.close();
    };
  }, [t, b, update]);
}
export function usePilot(t?: string, b?: string, version = '') {
  const [n, bump] = useState(0),
    refresh = useCallback(() => bump((v) => v + 1), []);
  useAutopilotUpdates(t, b, refresh);
  const result = useResource<Pilot>(t && b ? pilotPath(t, b) : null, version + ':' + n);
  return {
    ...result,
    data: typeof result.data?.feature_enabled === 'boolean' ? result.data : null,
    refresh,
  };
}
export function publishResult(task: string, branch: string, view: Pilot) {
  const s = view.active_session;
  publishAutopilot({
    task_id: task,
    branch_id: branch,
    session_id: s?.id ?? null,
    status: s?.status ?? view.plan_status,
    revision: s?.revision ?? view.plan_version,
  });
}
export const activeStatus = (s?: string) =>
  ['running', 'waiting_async', 'evaluating'].includes(s ?? '');
export const pausedStatus = (s?: string) =>
  ['blocked_user', 'interrupted', 'checkpoint_paused'].includes(s ?? '');
export const statusLabels: Record<string, string> = {
  running: '推进中',
  waiting_async: '等待实验与编码',
  evaluating: '验收复核中',
  blocked_user: '受阻待拍板',
  interrupted: '异常中断',
  checkpoint_paused: '检查点暂停',
};
export const planLabel = (plan?: string, hasPlan = false) =>
  plan === 'planning'
    ? '计划模式（只读）'
    : plan === 'revision_pending'
      ? '计划变更待批'
      : plan === 'skipped'
        ? hasPlan ? '逐轮协作（已手写计划）' : '逐轮协作（已跳过计划）'
        : '逐轮协作';
export function pilotError(e: unknown) {
  const labels: Record<string, string> = {
    auto_loop_active: '已有实验自动迭代，需要先确认接管。',
    plan_pending: '请回到对话中的研究计划提案处理。',
    autopilot_disabled: '当前部署已停用持续推进，请使用逐轮协作。',
    control_version_conflict: '任务状态已变化，请核对后重试。',
    revision_conflict: '内容已更新，请刷新后重试。',
    external_decision: '请在原审批入口处理此项。',
    branch_readonly: '当前分支为只读。',
  };
  return (e instanceof ApiError && e.code && labels[e.code]) || messageOf(e);
}
/** 键绑定命令的实体、参数及乐观版本；慢响应不能落到切换后的编辑界面。 */
export function useScopedCommand(scope: string) {
  const pending = useRef<{ signature: string; id: string } | null>(null),
    req = useRef<{ scope: string; controller: AbortController } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  // 在新段首次可交互前交接请求锁，旧段清理只取消自己发出的请求。
  useLayoutEffect(() => {
    pending.current = null;
    setBusy(false);
    setError('');
    return () => {
      if (req.current?.scope !== scope) return;
      req.current.controller.abort();
      req.current = null;
    };
  }, [scope]);
  async function execute<T>(
    params: unknown,
    work: (id: string, sig: AbortSignal) => Promise<T>,
    done: (value: T) => void,
    onError?: (e: unknown) => boolean | void,
  ) {
    if (req.current) return;
    const signature = JSON.stringify([scope, params]);
    if (pending.current?.signature !== signature)
      pending.current = { signature, id: crypto.randomUUID() };
    const c = new AbortController();
    req.current = { scope, controller: c };
    setBusy(true);
    setError('');
    try {
      const value = await work(pending.current.id, c.signal);
      if (!c.signal.aborted) {
        pending.current = null;
        done(value);
      }
    } catch (e) {
      if (!c.signal.aborted && !onError?.(e)) setError(pilotError(e));
    } finally {
      if (!c.signal.aborted) {
        req.current = null;
        setBusy(false);
      }
    }
  }
  return { execute, busy, error };
}
