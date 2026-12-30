import { isAutopilotUpdate, isAutopilotEvent, publishAutopilot } from './autopilotApi';
import { probeSessionOnStreamError } from '../../shared/auth/auth';
import { useEffect } from 'react';
import { api, send } from '../../shared/api/api';
import type { Helper, Mode, Mount, MountInput, SavedExport, Stage } from './runtimeContract';
import { researchApi, researchPath } from './api';

export const designLabels = {
  hypothesis: '可证伪假设', baseline_plan: '基线对照方案', controlled_variables: '单变量控制策略',
  data_validity: '样本代表性与防泄密说明', verifier_checks: '裁判核验要点',
};
export type Design = Record<keyof typeof designLabels, string>;
export const designKeys = Object.keys(designLabels) as (keyof Design)[];
export type Visibility = 'shared' | 'verifier_only';
export type Constraint = {metric:string; op:'<='|'<'|'=='|'>'|'>='; value:number};
type MetricSpec = { primary_metric:string; direction:'maximize'|'minimize'; constraints:Constraint[]; seed:number };
type Metrics = { primary_value:number; delta_vs_baseline:number|null; values:Record<string,number>;
  constraints_passed:boolean; failed_constraints:Constraint[] };
type Asset = { name:string; bytes:number; sha256:string; storage_key:string };
export type Limits = { max_valid_runs:number; max_total_executions:number; max_crash_retries_per_step:number; early_stop_no_improve:number };
export type ExternalCoding = {allow_external_coding?:boolean;external_agent?:'antigravity'|'codex'|null;external_model?:string|null};
type Loop = ExternalCoding & Partial<Limits> & {enabled?:boolean; status?:string; stop_reason?:string|null; grant_id?:string;
  grant_budgets?:ReturnType<typeof deriveGrantBudgets>; used_valid_runs?:number; used_total_executions?:number;
  consecutive_no_improve?:number; active_attempt_id?:string|null; pending_run_id?:string|null; agent_run_id?:string|null;
  budget_root_id?:string; crash_retries?:number; last_result?:unknown};
export type Series = {
  verifier_commit_sha?: string | null;
  id:string; branch_id:string; target_node_id:string; title:string; goal:string; design_plan:Design|null;
  runner_kind:'python-sandbox-v1'|'provisioner-v1'; runtime_profile:string; verifier_mode:Mode; asset_mounts:Mount[]; status:'draft'|'locked'|'archived'; timeout_seconds:number;
  metric_spec:MetricSpec; verifier_sha256:string; baseline_experiment_id:string|null;
  input_manifest:(Asset & { visibility:Visibility; kind:'source_body'|'source_original'|'knowledge_body'|'inline_text'|'inline_json'; version_id:string|null; ref_id:string|null })[];
  auto_loop_config:Loop; auto_loop_usage:{model_requests:number|null; tool_calls:number; active_seconds:number}|null;
  run_counts:Record<string,number>; best_summary:{id:string; iteration_no:number; metrics:Metrics|null}|null;
  locked_at:string|null; created_at:string;
};
export type Detail = Series & {verifier_precheck?:import('./autopilotApi').Precheck|null;ruled_out:string; verifier_script:string; leaderboard:Attempt[]};
export type Attempt = {
  code_source?: 'pg_inline' | 'git_commit'; code_commit_sha?: string | null;
  coding_delegation_id?: string | null; coding_agent_label?: string | null;
  runtime_profile:string; runtime_image_digest:string|null; verifier_mode:string; helper_files:Helper[];
  queue_pool:string|null; queue_position:number|null; execution_stage:Stage|null; failure_category:string|null; failure_hint:string|null; export_summary:SavedExport|null;
  series_id:string|null; legacy:boolean; target_node_id:string|null; iteration_no:number|null;
  parent_experiment_id:string|null; hypothesis_delta:string|null; verdict:'keep'|'discard'|'crash'|'needs_review'|null;
  metrics:Metrics|null; artifacts:(Asset & {mime_type:string})[]; duration_ms:number|null; exit_code:number|null;
  started_at:string|null; finished_at:string|null; created_at:string; script_key:string|null;
  ancestor_digest:string|null; brief_digest:string|null; evidence_ids:string[];
  id: string;
  branch_id: string;
  status: string;
  question: string;
  hypothesis: string;
  source_revision_id: string;
  reason: string | null;
  evidence_id: string | null;
  image: string;
  script_sha256: string;
  input_sha256: string;
  timeout_seconds: number;
  case_count: number;
  reproduced_from: string | null;
  result: {
    conclusion: string;
    limitation: string;
    cases: {
      id: string;
      fault: string;
      observed_context_has_gold: boolean;
      reranked_context_has_gold: boolean;
      observed_answer_correct: boolean;
    }[];
  } | null;
};

export type RunDetail = Omit<Attempt,'helper_files'> & {helper_files:(Helper & {content:string})[];dataset:unknown; experiment_script:string|null; unified_diff:string|null;
  diff_against_id:string|null; stdout_preview:string|null; stderr_preview:string|null};
export type Attempts = {enabled:boolean; items:Attempt[]};
export type Patch = Partial<Pick<Detail,'title'|'goal'|'metric_spec'|'timeout_seconds'|'verifier_script'> & {
  runtime_profile:string; verifier_mode:Mode; asset_mounts:MountInput[]; design_plan:Design; input_visibilities:Record<string,Visibility>}>;
export type RunAction = 'approve'|'reject'|'cancel'|'reproduce'|'acknowledge_stop'|'record_ruled_out'|'review_verdict';
export type Command = {url:string; method?:'DELETE'|'PATCH'|'POST'; body:Patch | {action:'start'|'stop'} & ExternalCoding & Partial<Limits>
  | {action:RunAction; reason?:string; verdict_choice?:'keep'|'discard'; expected_revision_id:string}};
export function execute(command:Command, operation_id:string, version:number, signal:AbortSignal) {
  // 自动迭代使用独立授权，后端拒收任务控制版本。
  return send<Detail|Series|Attempt|{deleted:true;series_id:string}>(command.url, {
    ...command.body, operation_id, ...(!command.url.endsWith('/auto-loop') && {expected_control_version:version}),
  },command.method,signal);
}
export const seriesPath = (task:string,id:string) => researchApi(task)+'/experiment-series/'+encodeURIComponent(id);
export const runPath = (task:string,id:string) => researchApi(task)+'/experiments/'+encodeURIComponent(id);
export const experimentLink = (task:string,branch:string,node:string,series?:string) =>
  researchPath(task)+'?'+new URLSearchParams({tab:'experiments',branch,node,...(series && {series})});
export const verdicts = {keep:'采纳',discard:'舍弃',crash:'报错',needs_review:'待复核'};
export const labels: Record<string, string> = {
  awaiting_approval: '待审批', approved: '已批准', dispatched: '等待执行器', running: '执行中',
  cancel_requested: '正在撤回', completed: '结果已收录', cancelled: '已取消', failed: '执行失败',
  timed_out: '执行超时', unknown: '状态未知', stale: '结果未采纳',
};

export const inFlight = ['approved','dispatched','running','cancel_requested'];
export const count = (s:Series,keys=Object.keys(s.run_counts)) => keys.reduce((n,k)=>n+(s.run_counts[k]??0),0);
export const busy = (s:Series) => s.auto_loop_config.enabled || count(s,[...inFlight,'awaiting_approval','unknown'])>0;
export function premiseSeries(id:string,nodes:{id:string;parent_id?:string|null}[],items:Series[]) {
  const parents = new Map(nodes.map(n=>[n.id,n.parent_id]));
  return items.filter(s=>{
    if(s.status==='archived' || (!s.auto_loop_config.enabled && !count(s,inFlight))) return false;
    const seen = new Set<string>();
    let target:string|null|undefined = s.target_node_id;
    while(target && !seen.has(target)){
      if(target===id) return true;
      seen.add(target);
      target=parents.get(target);
    }
    return false;
  });
}
export function deriveGrantBudgets(n:number) {
  return { model_requests:Math.min(n*6,60),tool_calls:Math.min(n*12,120),searches:0,active_seconds:Math.min(n*300,3600) };
}
export function formatDurationSec(n:number) {
  return (n>=60 ? Math.floor(n/60)+' 分' : '') + (n%60 || !n ? n%60+' 秒' : '');
}
export function parseInteger(text:string,min:number,max:number,label:string) {
  const n = Number(text);
  if(!/^\d+$/.test(text.trim()) || !Number.isInteger(n) || n<min || n>max)
    throw new Error(label+'须为 '+min+' 至 '+max+' 之间的整数。');
  return n;
}
export function isExperimentUpdate(kind:string) {
  return kind==='research_experiment_updated'||kind==='coding_delegation_updated'||kind==='coding_clarification_updated';
}
export type ExperimentEvent = {task_id:string;branch_id:string;series_id:string|null;status:string};
const eventName='workbench:experiment';
export function isExperimentEvent(data:unknown):data is ExperimentEvent {
  return !!data && typeof data==='object'
    && 'task_id' in data && typeof data.task_id==='string'
    && 'branch_id' in data && typeof data.branch_id==='string'
    && 'series_id' in data && (data.series_id===null || typeof data.series_id==='string')
    && 'status' in data && typeof data.status==='string';
}
export function publishExperiment(data:ExperimentEvent){
  window.dispatchEvent(new CustomEvent(eventName,{detail:data}));
}
export function useExperimentUpdates(task:string,branch:string|undefined,update:(data:ExperimentEvent)=>void) {
  useEffect(()=>{
    const listen=(event:Event)=>{
      const data=(event as CustomEvent<ExperimentEvent>).detail;
      if(data.task_id===task && (!branch || data.branch_id===branch)) update(data);
    };
    window.addEventListener(eventName,listen);
    return ()=>window.removeEventListener(eventName,listen);
  },[task,branch,update]);
}
// 从会话快照的游标续订，避免每次换页重放整段对话。
export function useExperimentStream(chat?:string|null) {
  useEffect(()=>{
    if(!chat || typeof EventSource==='undefined') return;
    const controller=new AbortController();
    let stream:EventSource|undefined;
    const path='/api/conversations/'+encodeURIComponent(chat);
    void api<{event_cursor:number}>(path+'/snapshot',{signal:controller.signal}).then(({event_cursor})=>{
      if(controller.signal.aborted || !Number.isInteger(event_cursor)) return;
      stream=new EventSource(path+'/events?after='+event_cursor);
      const source=stream;
      source.onerror=()=>{void probeSessionOnStreamError(source)};
      stream.addEventListener('conversation',event=>{
        if(controller.signal.aborted) return;
        const item=JSON.parse(event.data);
        if(isAutopilotUpdate(item.kind) && isAutopilotEvent(item.data)) publishAutopilot(item.data);
        if(isExperimentUpdate(item.kind) && isExperimentEvent(item.data)) publishExperiment(item.data);
      });
      stream.addEventListener('closed',()=>stream?.close());
    }).catch(()=>{ /* 切换会话或离线时由列表刷新兜底。 */ });
    return ()=>{controller.abort();stream?.close()};
  },[chat]);
}
