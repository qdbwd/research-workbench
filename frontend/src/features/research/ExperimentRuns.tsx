import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { ErrorBox, ExternalSource } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { returnLinkState } from '../../shared/ui/Workbench';
import { researchPath, type ResearchTask } from './api';
import type { OpenPreview } from '../chat/preview/spec';
import { labels, runPath, verdicts, type Attempt, type Detail, type RunAction, type RunDetail } from './experimentApi';
import { ExperimentDialog, codeClass, Diff } from './ExperimentDialog';
import { ResearchExperimentResult } from './ExperimentResult';

import { CodeFiles, FailureCard, isLive, isLog, RunLogs, RunMeta } from './RuntimeRun';
import { agentLabel } from './codingBridgeApi';
import { ExportCard } from './ExperimentExport';

export const panel='grid min-w-0 gap-3.5 rounded-2xl border border-line bg-white px-5 py-[18px] max-md:p-3.5';
export const row='flex flex-wrap items-center gap-2';
export const tableWrap='min-w-0 max-h-[360px] overflow-auto rounded-xl border border-line';
export const table='tabular-nums w-full border-collapse text-left text-[12.5px] [&_th]:sticky [&_th]:top-0 [&_th]:bg-canvas [&_th]:text-muted [&_th]:whitespace-nowrap [&_th]:p-2.5 [&_td]:border-t [&_td]:border-line [&_td]:p-2.5 [&_td]:align-top';
export function Subtabs({names,current,select}:{names:string[];current:number;select:(index:number)=>void}){
  return <div className="flex flex-wrap gap-1.5" role="tablist">{names.map((name,i)=>
    <button type="button" role="tab" aria-selected={current===i} key={i} onClick={()=>select(i)}
      className="cursor-pointer rounded-full border border-line bg-white px-3 py-1 text-xs font-medium text-control hover:bg-canvas aria-selected:border-[#cde0d8] aria-selected:bg-[#eef5f2] aria-selected:font-semibold aria-selected:text-brand">{name}</button>)}</div>
}
function Status({run:r}:{run:Attempt}){
  return <span className="flex flex-wrap gap-1"><StatusPill tone={r.status==='awaiting_approval'?'warning':'neutral'}>{labels[r.status]??'待核对'}</StatusPill>
    {r.verdict && verdicts[r.verdict] !== labels[r.status] && <StatusPill tone={r.verdict==='keep'?'success':r.verdict==='crash'?'danger':r.verdict==='needs_review'?'warning':'neutral'}>{verdicts[r.verdict]}</StatusPill>}
    {r.code_source==='git_commit'&&r.code_commit_sha&&<span className="text-xs text-muted font-mono tabular-nums">{agentLabel(r.coding_agent_label)} {r.code_commit_sha.slice(0,8)}</span>}
    {r.code_source!=='git_commit'&&<ExternalSource label={r.coding_agent_label} experiment/>}</span>
}
export function formatMetric(value:number):string{
  return Number.isInteger(value)?String(value):String(Number(value.toPrecision(6)));
}
function measured(value:number|undefined){
  return value==null?'缺失':formatMetric(value);
}
export function Board({series:s,selected,choose}:{series:Detail;selected?:string;choose:(id:string)=>void}){
  if(!s.leaderboard.length) return <div className="rounded-xl border border-dashed border-line p-6 text-center text-muted">
    <strong>尚无实验运行记录</strong><br/>{s.status==='draft'?'请先审阅实验设计框架、输入与裁判，锁定后再提交基线实验。':
      s.status==='locked'?'可在研发对话中提交第 1 轮基线运行，或开启有界自动迭代。':'本系列已归档。'}</div>;
  return <div className={tableWrap}><table className={table}><thead><tr>
    {['轮次','状态 / 判定',s.metric_spec.primary_metric,'较基线','硬约束','耗时','本轮单变量假设改动'].map((title,i)=><th key={i} className={i===1?'min-w-44':i===4?'min-w-24':undefined}>{title}</th>)}
  </tr></thead><tbody>{s.leaderboard.map(r=>{
    const delta=r.metrics?.delta_vs_baseline, best=s.baseline_experiment_id===r.id;
    const good=delta && (s.metric_spec.direction==='maximize'?delta>0:delta<0);
    const hypothesis=r.hypothesis_delta||r.hypothesis||'';
    return <tr key={r.id} onClick={()=>choose(r.id)} className={'cursor-pointer hover:bg-canvas '+(selected===r.id?'bg-[#f3f9f6]':'')}>
      <td className={best?'shadow-[inset_3px_0_0_#225d4d]':''}><button type="button" className="cursor-pointer font-semibold text-brand" aria-pressed={selected===r.id}>#{r.iteration_no}</button>
        {best && <StatusPill tone="success">最佳</StatusPill>}</td>
      <td className="min-w-44"><Status run={r}/><RunMeta run={r} brief/></td><td>{r.metrics?.primary_value==null?'—':formatMetric(r.metrics.primary_value)}</td>
      <td className={'whitespace-nowrap '+(!delta?'text-muted':good?'text-brand':'text-danger')}>{delta==null?'—':(delta>0?'+':'')+formatMetric(delta)}</td>
      <td className="min-w-24">{!r.metrics?'—':!s.metric_spec.constraints.length?'无约束':r.metrics.constraints_passed?'全部通过':
        <span className="text-danger">超标 {r.metrics.failed_constraints.map(c=>c.metric+'='+measured(r.metrics?.values[c.metric])+'（限 '+c.op+c.value+'）').join('、')}</span>}</td>
      <td className="whitespace-nowrap">{r.duration_ms==null?'—':r.duration_ms+'ms'}</td>
      <td className="min-w-36"><div className="line-clamp-3 [overflow-wrap:anywhere]" title={hypothesis||undefined}>{hypothesis}</div></td>
    </tr>
  })}</tbody></table></div>
}
export const taskReadonlyReason='当前任务未开放，仅可查看或处理实验收尾。';
export const archiveReason=(branchArchived:boolean,seriesArchived=false)=>
  branchArchived?'当前分支已归档为只读':seriesArchived?'该实验系列已归档为只读':'';
export type Controls={task:ResearchTask;version:number;branchArchived:boolean;taskReadonly:boolean;unavailable:string;open:OpenPreview;refresh:()=>void;choose:(id:string)=>void};
export function RunCard({series:s,id,task,version,branchArchived,taskReadonly,unavailable,open,refresh,choose}:Controls & {series?:Detail;id:string}){
  const location=useLocation();
  const [compare,setCompare]=useState<string|null>(null);
  const params=new URLSearchParams(location.search);
  const requestedAttempt=params.get('attempt'), initialView=params.get('view');
  const cardRef=useRef<HTMLElement>(null);
  const lastTarget=useRef<{id:string;logs:boolean}|null>(null);
  const [tab,setTab]=useState(initialView==='logs'?2:0);
  useEffect(()=>{if(initialView==='logs')setTab(2)},[initialView,id]);
  const [action,setAction]=useState<RunAction>();
  const url=runPath(task.id,id);
  const detail=useResource<RunDetail>(url+(compare?'?diff_against='+encodeURIComponent(compare):''),version);
  // 更换对比轮次时保留同一次运行的最后详情，不借用另一轮或另一分支的响应。
  const [previous,setPrevious]=useState<{url:string;data:RunDetail}>();
  useEffect(()=>{
    if(detail.data) setPrevious({url,data:detail.data});
  },[url,detail.data]);
  const r=detail.data??(detail.loading&&previous?.url===url?previous.data:null);
  const renderedId=r?.id;
  useEffect(()=>{
    if(!renderedId || requestedAttempt!==renderedId){
      lastTarget.current=null;
      return;
    }
    const logs=initialView==='logs';
    if(logs && tab!==2) return;
    if(lastTarget.current?.id!==renderedId || (logs && !lastTarget.current.logs))
      cardRef.current?.scrollIntoView?.({block:'start'});
    lastTarget.current={id:renderedId,logs};
  },[requestedAttempt,renderedId,initialView,tab]);
  if(!r) return <ErrorBox message={detail.error}/>;
  const other=s?.leaderboard.filter(item=>item.id!==id)??[];
  const files=r.artifacts.filter(a=>!isLog(a.name));
  const href=(name:string)=>url+'/artifacts/'+encodeURIComponent(name);
  const back=returnLinkState(location,'返回独立实验');
  const root=researchPath(task.id);
  const archived=archiveReason(branchArchived,!r.legacy&&s?.status==='archived');
  const reason=(op:RunAction)=>archived||(['acknowledge_stop','cancel','reject'].includes(op)?''
    : (taskReadonly?taskReadonlyReason:'')||(['approve','reproduce'].includes(op)?unavailable:''));
  const button=(op:RunAction,label:string)=><><Button compact variant={op==='approve'||op==='acknowledge_stop'?'primary':'secondary'} aria-describedby={reason(op)?'run-'+r.id+'-'+op:undefined} title={reason(op)} disabled={!!reason(op)} onClick={()=>setAction(op)}>{label}</Button>{reason(op)&&<small id={'run-'+r.id+'-'+op} className="text-muted">{reason(op)}</small>}</>;
  return <section ref={cardRef} className={panel} aria-busy={detail.loading}>
    <ErrorBox message={detail.error}/>
    <header className={row+' justify-between'}>
      <div className={row}><h3 className="m-0 text-[15px] font-semibold">{r.legacy?r.question:'第 '+r.iteration_no+' 轮运行详情'}</h3><Status run={r}/></div>
      {r.status==='unknown'&&button('acknowledge_stop','确认已停（解锁交付）')}
    </header>
    <div className={row+' text-xs text-muted'}>
      {new Date(r.created_at).toLocaleString('zh-CN')}{r.exit_code!=null && ' · 退出码 '+r.exit_code}
      {r.reproduced_from && ' · 复现自 #'+s?.leaderboard.find(x=>x.id===r.reproduced_from)?.iteration_no}
      <Link to={`${root}?tab=map&branch=${encodeURIComponent(r.branch_id)}&revision=${encodeURIComponent(r.source_revision_id)}`} state={back}>固定研究版本 ↗</Link>
      {r.evidence_id && <Link to={root+'/evidence/'+encodeURIComponent(r.evidence_id)} state={back}>查看实验回执和全部指标 ↗</Link>}
    </div>
    <div className="rounded-xl bg-canvas p-3"><strong className="block text-xs text-muted">{r.legacy?'实验假设':'本轮单变量假设改动'}</strong>{r.hypothesis_delta||r.hypothesis}</div>
    {!r.legacy&&<RunMeta run={r}/>}<FailureCard run={r}/>
    {r.reason && <span>{r.reason}</span>}
    {r.legacy?<><span>早期版本只读记录 · {r.image} · {r.case_count} 题 · {r.timeout_seconds} 秒</span>
      <div>脚本 SHA256 · <code>{r.script_sha256.slice(0,16)}…</code></div>
      <ResearchExperimentResult result={r.result} status={r.status}/></>:<>
      {r.metrics && <div className="grid max-h-48 gap-2 overflow-auto text-xs">
        <div className={row}>全部实测指标 {Object.entries(r.metrics.values).map(([key,v])=><span className="rounded-md bg-canvas p-1" key={key}>{key} = {formatMetric(v)}</span>)}</div>
        {s?.metric_spec.constraints.map((c,i)=>{
          const failed=r.metrics?.failed_constraints.some(x=>x.metric===c.metric&&x.op===c.op&&x.value===c.value);
          return <span key={i} className={failed?'text-danger':'text-brand'}>{c.metric} = {measured(r.metrics?.values[c.metric])}（要求 {c.op} {c.value} · {failed?'超标':'通过'}）</span>
        })}
      </div>}
      <div className={row}>
        {r.status==='awaiting_approval' && <>{button('approve','审阅并决策（批准 / 驳回）')}{button('reject','驳回提案')}</>}
        {['awaiting_approval','approved','dispatched','running'].includes(r.status)&&button('cancel','取消运行')}
        {r.verdict==='needs_review'&&button('review_verdict','人工复核：采纳 / 舍弃')}
        {(r.verdict==='discard'||r.verdict==='crash')&&button('record_ruled_out','写入节点已排除方向')}
        {['completed','failed','timed_out','cancelled','stale'].includes(r.status)&&button('reproduce','原样复现')}
      </div>
      <ExportCard taskId={task.id} run={r} refresh={refresh} disabled={archived}/>
      <Subtabs names={['代码差异','代码文件（'+(1+(r.helper_files?.length??0))+'）',(isLive(r)?'实时日志':'运行日志')+(r.stderr_preview?'（含报错）':''),'图表与数据（'+files.length+'）']} current={tab} select={setTab}/>
      {tab===0&&<>
        {!!other.length&&<Select aria-label="对比基线" value={r.diff_against_id??''} onValueChange={setCompare}>
          {!r.diff_against_id&&<Select.Option value="" disabled>选择对比轮次</Select.Option>}
          {other.map(o=><Select.Option value={o.id} key={o.id}>第 {o.iteration_no} 轮{o.id===s?.baseline_experiment_id?' · 当前最佳基线':''}</Select.Option>)}
        </Select>}
        {r.diff_against_id?<Diff text={r.unified_diff||'脚本一致'}/>:<>尚无对比基线，以下展示完整脚本。<pre className={codeClass}>{r.experiment_script}</pre></>}
      </>}
      {tab===1&&<CodeFiles run={r}/>}
      {tab===2&&<RunLogs url={url} run={r}/>}

      {tab===3&&<div className="grid max-h-72 gap-2 overflow-auto">{files.length?files.map(a=><div key={a.name} className={row+' rounded-xl border border-line p-3'}>
        <span className="mr-auto">{a.name} · {a.bytes} 字节</span>
        <Button compact variant="secondary" onClick={e=>open({id:href(a.name),kind:'experiment_artifact',seriesId:s?.id,label:a.name,
          endpoint:href(a.name),fullUrl:href(a.name),image:a.mime_type==='image/png'},e.currentTarget)}>右侧分栏预览</Button>
        <a href={href(a.name)} download={a.name}>下载</a>
      </div>):'暂无图表与数据产物。'}</div>}
    </>}
    {action && <ExperimentDialog task={task} series={s} run={r} action={action} disabled={reason(action)} rejectDisabled={reason('reject')} onClose={()=>setAction(undefined)}
      onConflict={refresh} onSuccess={next=>{setAction(undefined);refresh();if(next) choose(next)}}/>}
  </section>
}
