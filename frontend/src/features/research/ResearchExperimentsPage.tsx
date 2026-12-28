import { isCompanionWindow } from '../../shared/companion/bridge';
import { useWorkspace } from '../../shared/state/workspace';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useParams, useSearchParams } from 'react-router-dom';
import { FlaskConical } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { BackLink, WorkbenchHeading } from '../../shared/ui/Workbench';
import { useResource } from '../../shared/api/api';
import { PreviewSplit, usePreviewTabs } from '../chat/preview/usePreviewTabs';
import { researchApi, researchPath, resolveBranchConversation, type BranchConversationList, type ResearchTask } from './api';
import type { ResearchMap } from './mapApi';
import { count, inFlight, seriesPath, useExperimentStream, useExperimentUpdates, type Attempts, type Detail, type ExperimentEvent, type Series } from './experimentApi';
import { CatalogContext, profileName, useCatalog, type Catalog } from './runtimeContract';
import { SeriesDetail } from './ExperimentSeries';
import { archiveReason, panel, row, RunCard, taskReadonlyReason } from './ExperimentRuns';

export function SeriesSummary({series:s}:{series:Series}){
  const running=count(s,inFlight), catalog=useCatalog();
  return <>
    <span className={row+' justify-between text-[11.5px] text-muted'}>
      <StatusPill tone={s.status==='draft'?'warning':s.status==='archived'?'neutral':'success'}>
        {s.status==='draft'?'草稿 · 待锁定':s.status==='archived'?'已归档 · 只读':s.auto_loop_config.enabled?'自动迭代中':
          running?'运行中 '+running:s.run_counts.unknown?'状态未知':'裁判已锁定'}
      </StatusPill>{count(s)} 轮
    </span>
    <strong className="text-[13.5px] font-semibold text-ink">{s.title}</strong>
    <span className={row+' text-[11.5px] text-muted'}>
      <span>{profileName(catalog,s.runtime_profile)}</span><span>{s.best_summary?.metrics?'最佳 '+s.metric_spec.primary_metric+'='+s.best_summary.metrics.primary_value:'暂无基线'}</span>
      {!!s.run_counts.awaiting_approval&&<StatusPill tone="warning">{s.run_counts.awaiting_approval} 待审批</StatusPill>}
      {[...s.input_manifest,...(s.asset_mounts??[])].some(f=>f.visibility==='verifier_only')&&<span>含仅裁判输入</span>}
    </span>
  </>
}
const item='grid w-full min-w-0 cursor-pointer gap-1.5 rounded-xl border border-line bg-white px-3 py-[11px] text-left hover:border-[#c5d6cf] aria-pressed:border-brand aria-pressed:bg-[#eef5f2]';
function ExperimentsScreen({taskId,branchId,embedded=false,onChanged}:{taskId:string;branchId?:string;embedded?:boolean;onChanged?:()=>void}){
  const [params,setParams]=useSearchParams();
  const location=useLocation();
  const [revision,bump]=useState(0);
  const workspaceVersion = useWorkspace().version;
  const version = revision + (isCompanionWindow() ? workspaceVersion : 0);
  const [guide,setGuide]=useState(false);
  const [archive,setArchive]=useState(false);
  const [history,setHistory]=useState(false);
  const [deleted,setDeleted]=useState<Set<string>>(()=>new Set());
  const [dismissedDeletionCount,dismissDeletion]=useState(0);
  const base=researchApi(taskId);
  const node=params.get('node'),sid=params.get('series'),attempt=params.get('attempt');
  const suffix=branchId?'?branch_id='+encodeURIComponent(branchId):'';
  const catalog=useResource<Catalog>('/api/research/runtime-profiles',version);
  const task=useResource<ResearchTask>(base+suffix,version);
  const branch=branchId??task.data?.viewed_branch_id??task.data?.head.branch_id??task.data?.write_branch_id??task.data?.main_branch_id;
  const branches=useResource<BranchConversationList>(embedded?null:base+'/branches',version);
  const list=useResource<Series[]>(base+'/experiment-series'+suffix,version);
  const map=useResource<ResearchMap>(base+'/map'+suffix,version);
  const runs=useResource<Attempts>(base+'/experiments'+suffix,version);
  const tabs=usePreviewTabs(taskId+':'+branch);
  const [manualFold,setManualFold]=useState(false);
  const autoFold=!!tabs.active&&!tabs.narrow;
  const folded=autoFold||manualFold;
  const refresh=useCallback(()=>{bump(v=>v+1);onChanged?.()},[onChanged]);
  useExperimentStream(isCompanionWindow()||embedded?null:resolveBranchConversation(branch,branches,task.data?.control_version).id);
  const receiveExperiment=useCallback(({status,series_id}:ExperimentEvent)=>{
    if(status==='deleted' && series_id) setDeleted(ids=>ids.has(series_id)?ids:new Set([...ids,series_id]));
    bump(v=>v+1);
  },[]);
  useExperimentUpdates(taskId,branch,receiveExperiment);
  const all=useMemo(()=>(list.data??[]).filter(s=>!deleted.has(s.id)),[list.data,deleted]);
  const visible=all.filter(s=>!node||s.target_node_id===node);
  const active=visible.filter(s=>s.status!=='archived'), archived=visible.filter(s=>s.status==='archived');
  const legacy=(runs.data?.items??[]).filter(r=>r.legacy);
  const listFailure=!list.data&&list.error;
  const historical=legacy.find(r=>r.id===attempt&&!sid);
  const target=sid??runs.data?.items.find(r=>r.id===attempt)?.series_id;
  const current=historical?undefined:visible.find(s=>s.id===target)??active[0]??archived[0];
  const detail=useResource<Detail>(current?seriesPath(taskId,current.id):null,version);
  const label=(id:string)=>map.data?.nodes.find(n=>n.id===id)?.question??'原研究主题';
  const observing=all.some(s=>s.auto_loop_config.enabled||count(s,inFlight)>0);
  useEffect(()=>{
    if(!observing) return;
    const timer=setInterval(isCompanionWindow() ? () => bump(v => v + 1) : refresh,3500);
    return ()=>clearInterval(timer);
  },[observing,refresh]);
  useEffect(()=>{
    if(current?.status==='archived') setArchive(true);
    if(historical) setHistory(true);
  },[current?.id,current?.status,historical]);
  const select=useCallback((series?:string,run?:string,clear=false)=>{
    const next=new URLSearchParams(params);
    for(const k of ['series','attempt','view']) next.delete(k);
    if(clear) next.delete('node');
    if(series) next.set('series',series);
    if(run) next.set('attempt',run);
    setParams(next,{replace:true,state:location.state});
  },[params,setParams,location.state]);
  // 先剔除删除事件指定的实体，旧列表的慢响应不能重新选中，也不会向它补发详情请求。
  const missing=(id:string)=>deleted.has(id)||Boolean(list.data&&!all.some(s=>s.id===id));
  const missingSelection=Boolean(sid&&missing(sid));
  const staleTabId=tabs.tabs.find(t=>t.seriesId&&missing(t.seriesId))?.id;
  const {close,replaceTab,tabs:openTabs}=tabs;
  useEffect(()=>{
    if(missingSelection) select(current?.id);
  },[missingSelection,current?.id,select]);
  useEffect(()=>{
    if(staleTabId) close(staleTabId);
  },[staleTabId,close]);
  const s=detail.data;
  // 将已审阅的最新裁判写回标签本身，切到另一系列后仍显示更新后的版本。
  useEffect(()=>{
    if(!s) return;
    const tab=openTabs.find(t=>t.kind==='experiment_verifier'&&t.seriesId===s.id);
    const label='裁判 · '+s.title;
    if(tab && (tab.script!==s.verifier_script || tab.label!==label)){
      replaceTab({...tab,script:s.verifier_script,label});
    }
  },[s,openTabs,replaceTab]);
  const preview=tabs;
  const branchArchived=Boolean(task.data?.viewed_branch_archived);
  const taskReadonly=task.data?.status!=='open';
  const readonly=archiveReason(branchArchived)||(taskReadonly?taskReadonlyReason:'');
  const unavailable=runs.data?.enabled?'':'当前部署未启用独立实验沙箱';
  const controls={version,refresh,branchArchived,taskReadonly,unavailable,open:preview.openSpec,choose:(id:string)=>select(current?.id,id)};
  const cards=(items:Series[])=>items.map(x=><button key={x.id} className={item} aria-pressed={x.id===current?.id} onClick={()=>select(x.id)}>
    <SeriesSummary series={x}/><span className="truncate text-[11.5px] text-muted">目标 · {label(x.target_node_id)}</span></button>);
  return <CatalogContext.Provider value={catalog.data}><PreviewSplit preview={preview} backLabel="返回独立实验">
    <section aria-label="独立实验工作区" className="grid min-w-0 gap-3 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
      {!embedded&&<><BackLink to={researchPath(taskId)}>返回研发任务</BackLink><WorkbenchHeading eyebrow="研发工作台" title="独立实验"/></>}
      {catalog.error&&<div role="alert">无法读取运行环境目录。<Button compact variant="secondary" onClick={refresh}>重新读取环境</Button></div>}
      <ErrorBox message={task.error||map.error||runs.error||(list.data?list.error:'')||detail.error}/>
      {runs.data?.enabled===false&&<div className="rounded-xl border border-line bg-canvas p-3 text-xs text-control">{unavailable}。仍可审阅、修订草稿和查看历史。批准运行、原样复现与自动迭代已禁用。</div>}
      {task.data&&readonly&&<span role="status">{readonly}</span>}
      {deleted.size>dismissedDeletionCount&&<div role="status" className={row+' text-brand'}>
        <span>空草稿已删除，系列列表和节点统计已刷新。</span>
        <Button compact variant="secondary" onClick={()=>dismissDeletion(deleted.size)}>知道了</Button>
      </div>}
      <div className="rounded-xl border border-line bg-canvas px-4 py-3 text-xs text-control">
        <div className={row}><FlaskConical size={15}/><strong>两阶段物理隔离实验引擎</strong>
          <Button className="ml-auto" compact variant="secondary" aria-expanded={guide} onClick={()=>setGuide(!guide)}>{guide?'收起':'查看'}运行机制</Button></div>
        {guide&&<div className="mt-2 grid gap-1 border-t border-line pt-2">
          <strong>1. 两阶段防作弊与留出真值隔离</strong>候选脚本只读公开输入。清场后，评测裁判独立读取留出真值，核验结果并算分出图。
          <strong>2. 并行与前提保护</strong>轻量环境、科学计算环境与显卡环境各自排队，空闲的资源池可同时执行。运行或自动迭代期间，目标及祖先节点的前提暂时锁定。简报变更时保留实测结果，交由人工复核。
          <strong>3. 有界自动迭代</strong>每次开启均有独立预算和早停条件，可随时中止，服务重启后不会自动续跑。
        </div>}
      </div>
      {node&&<div className={row}>已按研究地图节点筛选「{label(node)}」<Button compact variant="secondary" onClick={()=>select(current?.id,attempt??undefined,true)}>清除筛选</Button></div>}
      {listFailure&&<section className={panel} aria-label="实验系列加载失败">
        <h2 className="m-0 text-[14.5px] font-semibold">实验系列加载失败</h2>
        <ErrorBox message={listFailure}/>
        <Button className="justify-self-start" variant="secondary" compact onClick={refresh}>重试加载实验系列</Button>
      </section>}
      {!list.data&&list.loading&&<div className={panel} role="status">正在读取实验系列…</div>}
      {/* 主题只注册了 md 和 lg，局部补齐 xl 对应的 1280px 断点。 */}
      {(list.data||legacy.length>0)&&<div className={'grid min-w-0 items-start gap-[18px] '+(folded?'':'lg:grid-cols-[248px_minmax(0,1fr)] xl:grid-cols-[264px_minmax(0,1fr)] min-[1280px]:grid-cols-[264px_minmax(0,1fr)]')}>
        {folded?<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3 text-xs text-brand">
          {autoFold?'已自动收起左侧实验系列':<Button compact variant="secondary" aria-expanded={false} onClick={()=>setManualFold(false)}>展开系列列表</Button>}
          <Select aria-label="切换系列" className="max-w-full" value={current?.id??historical?.id}
            onValueChange={id=>legacy.some(r=>r.id===id)?select(undefined,id):select(id)}>
            {visible.map(x=><Select.Option key={x.id} value={x.id}>{x.title}{x.status==='archived'?'（已归档）':''}</Select.Option>)}
            {legacy.map(x=><Select.Option key={x.id} value={x.id}>{x.question}（早期版本{node?' · 未归属节点':''}）</Select.Option>)}
          </Select></div>:<aside className={panel+' max-h-[260px] overflow-y-auto lg:sticky lg:top-14 lg:max-h-[calc(100dvh-80px)]'}>
          {list.data&&<>
            <div className={row+' justify-between'}>
              <h2 className="m-0 text-[14.5px] font-semibold">实验系列（{active.length}）</h2>
              <Button compact variant="secondary" aria-expanded onClick={()=>setManualFold(true)}>收起</Button>
            </div>
            <div className="grid min-w-0 gap-2">{cards(active)}{!active.length&&'当前无活跃实验系列。'}</div>
            {!!archived.length&&<><Button compact variant="secondary" aria-expanded={archive} onClick={()=>setArchive(!archive)}>已归档实验系列（{archived.length}）</Button>
              {archive&&cards(archived)}</>}
          </>}
          {!!legacy.length&&<>
            <div className={row}>
              <Button compact variant="secondary" aria-expanded={history} onClick={()=>setHistory(!history)}>早期版本实验（{legacy.length}）</Button>
              {node&&<span className="text-xs text-muted">未归属节点 · 不计入当前筛选</span>}
            </div>
            {history&&legacy.map(r=><button key={r.id} className={item} aria-pressed={historical?.id===r.id} onClick={()=>select(undefined,r.id)}>{r.question} · 历史只读</button>)}</>}
        </aside>}
        {task.data&&historical?<RunCard {...controls} task={task.data} id={historical.id} key={historical.id}/>:
          task.data&&s?<SeriesDetail {...controls} series={s} task={task.data} key={s.id} attempt={attempt??undefined}/>:
          task.data&&current&&!s&&!detail.error?<div className={panel} role="status">正在读取实验系列详情…</div>:
          !current&&list.data&&!list.loading&&<div className={panel}>暂无实验系列。可在研究地图节点点击「在对话中发起实验」，或在研发对话中让助手起草实验系列。</div>}
      </div>}
    </section>
  </PreviewSplit></CatalogContext.Provider>
}
export function ResearchExperimentsPage(){
  const {taskId}=useParams();
  const [params]=useSearchParams();
  const branch=params.get('branch')??undefined;
  return taskId?<ExperimentsScreen key={taskId+':'+branch} taskId={taskId} branchId={branch}/>:null;
}
export function EmbeddedResearchExperiments(props:{taskId:string;branchId?:string;onChanged?:()=>void}){
  return <ExperimentsScreen key={props.taskId+':'+props.branchId} {...props} embedded/>
}
