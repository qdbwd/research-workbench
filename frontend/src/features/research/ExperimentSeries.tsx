import { VerifierPrecheck } from './VerifierPrecheck';
import { activeStatus, usePilot, type Precheck } from './autopilotApi';
import { CodingCard, CodingHistory, applied, pendingQuestion } from './CodingCard';
import { CodingDialog } from './CodingDialog';
import { active, blocked, useCoding, type Delegation } from './codingBridgeApi';
import { SystemLink } from './CodingFields';
import { Terminal } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { LockKeyhole, ShieldCheck, RotateCcw } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { researchPath } from './api';
import { busy, count, designKeys, designLabels, formatDurationSec, inFlight, publishExperiment, seriesPath, type Detail } from './experimentApi';
import { ExperimentDialog, codeClass, type SeriesAction } from './ExperimentDialog';
import type { DraftSection } from './ExperimentForms';
import { archiveReason, Board, panel, row, RunCard, Subtabs, table, tableWrap, taskReadonlyReason, type Controls } from './ExperimentRuns';

import { categories52, modeName, profileName, useCatalog } from './runtimeContract';
import { GpuNote } from './RuntimeFields';
import { bytes } from '../sources/assets';

const neutral='rounded-xl border border-line bg-canvas p-3 text-xs text-control';
const green='rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3 text-xs text-brand';
const warning='rounded-xl border border-[#eed7ab] bg-[#fef8ec] p-3 text-xs text-[#80551d]';
export function Budget({series:s}:{series:Detail}){
  const limits=s.auto_loop_config.grant_budgets, used=s.auto_loop_usage;
  if(!limits) return null;
  return <div className="mt-2 grid gap-2.5 border-t border-[#cde0d8] pt-2 md:grid-cols-3">
    {([['model_requests','模型请求（独立预算袋）'],['tool_calls','工具调用'],['active_seconds','活跃耗时（搜索限 0）']] as const).map(([key,label])=>{
      const n=used?.[key],max=limits[key];
      const format=key==='active_seconds'?formatDurationSec:(v:number)=>v+' 次';
      const pct=n==null?0:Math.min(100,Math.round(100*n/Math.max(1,max)));
      return <div className="grid min-w-0 content-start gap-1 text-[11.5px]" key={key}>
        <div className="flex flex-wrap justify-between gap-1.5"><span>{label}</span>
          {n==null?<span className="text-[#b45309]">{key==='model_requests'?'账本暂不可读':'用量暂不可读'}</span>:format(n)+' / '+format(max)}</div>
        <div role="progressbar" aria-label={label} aria-valuenow={n??undefined} aria-valuemax={max} className={'h-1.5 overflow-hidden rounded-full '+(n==null?'bg-[#d1d5db]':'bg-brand/15')}>
          <div className={'h-full rounded-full transition-[width] '+(pct>=85?'bg-[#b45309]':'bg-brand')} style={{width:pct+'%'}}/>
        </div>
        {n==null && key==='model_requests' && '暂时无法展示用量，后台执行仍严格核账。'}
      </div>
    })}
  </div>
}
export function SeriesDetail({series:s,attempt,...controls}:Controls & {series:Detail;attempt?:string}){
  const {task,unavailable,branchArchived,taskReadonly,open,refresh,choose}=controls;
  const [params,setParams]=useSearchParams();
  const viewedBranch = task.viewed_branch_id ?? task.head.branch_id ?? task.write_branch_id ?? task.main_branch_id;
  const otherBranch = Boolean(viewedBranch && viewedBranch !== s.branch_id);
  const checkPilot = s.status === 'locked' && !branchArchived && !taskReadonly && viewedBranch === s.branch_id;
  const pilot = usePilot(checkPilot ? task.id : undefined, s.branch_id, String(controls.version));
  const [checked,setChecked]=useState<Precheck|null>(null);
  const review=checked&&checked.verifier_sha256===s.verifier_sha256&&(!s.verifier_precheck||checked.checked_at>=s.verifier_precheck.checked_at)?checked:s.verifier_precheck;
  const pilotReason = otherBranch ? '实验不属于当前分支，请回到对应分支后再开启。'
    : checkPilot && pilot.error ? '未能核对当前分支的推进状态，请刷新后再开启。'
    : checkPilot && pilot.loading && !pilot.data ? '正在核对当前分支的推进状态。'
    : activeStatus(pilot.data?.active_session?.status) ? '本分支正由持续推进统一安排实验。请先切回逐轮协作，再开启单系列自动迭代。' : '';
  const location=useLocation();
  const [localTab,setLocalTab]=useState(s.status==='draft'?1:0);
  const verifierView=params.get('view')==='verifier';
  const tab=verifierView?2:localTab;
  function setTab(next:number){
    setLocalTab(next);
    if(verifierView && next!==2){
      const query=new URLSearchParams(params);
      query.delete('view');
      setParams(query,{replace:true,state:location.state});
    }
  }
  const [dialog,setDialog]=useState<{action:SeriesAction;focusSection?:DraftSection}>();
  const action=dialog?.action;
  function setAction(next?:SeriesAction,focusSection?:DraftSection){
    setDialog(next?{action:next,focusSection}:undefined);
  }
  const runTarget=useRef<HTMLDivElement>(null);
  const archived=s.status==='archived', draft=s.status==='draft', loop=s.auto_loop_config;
  const stop=archiveReason(branchArchived,archived);
  const coding=useCoding(task.id,s.branch_id,s.id);
  const [create,showCreate]=useState<{previous?:Delegation}>();
  const codingId=useId();
  const loadErrorId=codingId+'-error';
  const enabled=coding.status?.feature_enabled===true;
  const items=enabled?coding.items:[];
  const current=items.find(active);
  const inProgress=!!current||enabled&&coding.status?.active_delegations.some(d=>d.series_id===s.id);
  const inProgressReason=inProgress?'本系列当前已有进行中的外部协同编码，完成后可发起下一轮或归档。':'';
  const readonly=stop||(taskReadonly?taskReadonlyReason:'');
  const locked=readonly||inProgressReason;
  const codingReason=locked||coding.error||(loop.enabled?'请先结束自动迭代。':blocked(coding.status));
  const described=inProgress?codingId:undefined;
  const proposals=items.filter(d=>d.status==='awaiting_approval');
  const latest=items.find(d=>!active(d)&&d.status!=='awaiting_approval');
  const showLast=latest&&!current&&!proposals.length&&!archived&&latest.status!=='discarded'
    &&(latest.repo_role==='verifier')===draft&&(!applied(latest,s)||!!latest.applied_experiment_id);
  const cards=[...(current?[current]:[]),...proposals,...(showLast?[latest]:[])];
  const history=items.filter(d=>!active(d)&&d.status!=='awaiting_approval'&&(!cards.includes(d)||applied(d,s)));
  const questions=(d:Delegation)=>coding.details.find(x=>x.delegation.id===d.id)?.clarifications??[];
  // 一个系列可能同时有在途编码和待批提议，优先让用户处理阻塞当前编码的请求。
  const urgent=cards.find(d=>d.status==='awaiting_permission'||pendingQuestion(questions(d))
    ||d.status==='awaiting_approval'||d.status==='completed'&&!applied(d,s));
  const entryReasonId=coding.error&&!locked?loadErrorId:codingId;
  const entry=enabled&&<Button compact className="max-md:min-h-9" variant="secondary" disabled={!!codingReason} aria-describedby={codingReason?entryReasonId:undefined} onClick={()=>showCreate({})}><Terminal aria-hidden="true" size={14}/>{draft?'外部协同编写裁判':'外部协同编写实验'}</Button>;
  const codingHint=enabled&&codingReason&&entryReasonId===codingId&&<div id={codingId} className="text-xs text-muted">{codingReason} {!locked&&!loop.enabled&&<SystemLink/>}</div>;
  const unknown=s.leaderboard.find(run=>run.status==='unknown');
  const hasUnknown=Boolean(unknown)||count(s,['unknown'])>0;
  const runBlock=hasUnknown?'存在未知状态的实验。请核对执行器是否已停止，并确认已停后再开启自动迭代。'
    :count(s,inFlight)>0?'有在途实验，请等待运行结束或取消后再开启自动迭代。'
    :count(s,['awaiting_approval'])>0?'有待审批的实验，请先处理提案再开启自动迭代。':'';
  const start=pilotReason||locked||unavailable||(draft?'请先锁定评测裁判':loop.enabled?'自动迭代已在运行中':runBlock);
  const showRunBlock=hasUnknown||Boolean(runBlock&&start===runBlock);
  const unknownLabel=unknown?.iteration_no==null?'未知运行':'第 #'+unknown.iteration_no+' 轮';
  function showUnknown(){
    if(!unknown) return;
    // 先切回榜单并选中轮次；仍由详情的核验弹窗确认，不直接改变运行状态。
    setLocalTab(0);
    choose(unknown.id);
    requestAnimationFrame(()=>runTarget.current?.scrollIntoView?.({block:'start'}));
  }
  const archive=locked||(busy(s)?'请先停止自动迭代并处理在途或待审批运行后再归档':'');
  const selected=s.leaderboard.find(r=>r.id===attempt)??s.leaderboard[0];
  const catalog=useCatalog(),mounts=s.asset_mounts??[];
  const smallJudge=s.input_manifest.filter(f=>f.visibility==='verifier_only').length;
  const total=s.input_manifest.length+mounts.length,judge=smallJudge+mounts.filter(m=>m.visibility==='verifier_only').length;
  const {primary_metric,direction,seed,constraints}=s.metric_spec;
  const base=s.best_summary;
  const nodeLink=researchPath(task.id)+'?'+new URLSearchParams({tab:'map',node:s.target_node_id,branch:s.branch_id});
  const edit=(label:string,section:DraftSection)=><Button compact variant="secondary" disabled={!!locked} aria-describedby={described} title={locked} onClick={()=>setAction('edit',section)}>{label}</Button>;
  const counts='有效轮 '+(loop.used_valid_runs??0)+'/'+loop.max_valid_runs+' · 总执行 '+(loop.used_total_executions??0)+'/'+loop.max_total_executions;
  return <div className="grid min-w-0 gap-3.5">
    <section className={panel}>
      <div className={row}>
        <StatusPill tone={draft?'warning':archived?'neutral':'success'}>{draft?'草稿 · 未锁定':archived?'已归档 · 只读':'评测裁判已锁定'}</StatusPill>
        {!!judge&&<StatusPill tone="warning"><LockKeyhole size={12}/> {judge} 份仅裁判可见真值</StatusPill>}
      </div>
      <div className={row+' justify-between'}><h2 className="m-0 text-[15.5px] font-semibold">{s.title}</h2>
        <div className={row}>{!draft&&entry}<Button compact variant={urgent||draft?'secondary':'primary'} aria-describedby={pilotReason?codingId+'-pilot':described} disabled={!!start} title={start} onClick={()=>setAction('start')}>{loop.enabled?'自动迭代运行中':'开启有界自动迭代'}</Button>
          <Button compact variant="secondary" title={archive} aria-describedby={described} disabled={!!archive} onClick={()=>setAction('archive')}>归档系列</Button>
          <Link className="text-xs" to={nodeLink}>前往研究地图节点 ↗</Link></div>
      </div>
      {pilotReason&&<p id={codingId+'-pilot'} className="m-0 text-xs text-muted">{pilotReason}</p>}
      {!draft&&codingHint}
      {coding.error&&(!create||!enabled||locked)&&<div id={loadErrorId} role="alert" className="text-xs text-control">{coding.error} <Button compact variant="secondary" onClick={coding.refresh}>重试</Button></div>}
      {showRunBlock&&<div className={warning+' '+row}>
        <span role="status" className="min-w-0 flex-1">{hasUnknown&&stop?'存在未知状态的实验。当前为只读，不能确认已停。':runBlock}</span>
        {unknown&&<Button compact variant="secondary" onClick={showUnknown}>查看{unknownLabel}{!stop&&'并确认已停'}</Button>}
      </div>}
      <div className={row+' text-xs text-muted'}>{profileName(catalog,s.runtime_profile)} · 裁判：{modeName(s.verifier_mode)} · <ShieldCheck size={13}/> 两阶段物理隔离</div>
      <GpuNote profile={s.runtime_profile}/><p className="m-0 text-control">{s.goal}</p>
      <dl className="m-0 grid gap-2.5 md:grid-cols-3 [&>div]:min-w-0 [&>div]:rounded-xl [&>div]:border [&>div]:border-[#eef0f2] [&>div]:bg-canvas [&>div]:px-3 [&>div]:py-2.5 [&_dt]:text-[11.5px] [&_dt]:text-muted [&_dd]:m-0 [&_dd]:mt-1 [&_dd]:font-semibold">
        <div><dt>主优化指标与方向</dt><dd>{primary_metric} · {direction==='maximize'?'最大化 ↑':'最小化 ↓'}（随机种子 {seed}）</dd></div>
        <div><dt>硬约束护栏</dt><dd className="max-h-24 overflow-auto">{constraints.map(c=>c.metric+' '+c.op+' '+c.value).join(' 且 ')||'无额外硬约束'}</dd></div>
        <div><dt>当前最佳基线 / 单轮超时</dt><dd>{base?'#'+base.iteration_no+' · '+base.metrics?.primary_value:'尚无基线'} · 上限 {s.timeout_seconds} 秒</dd></div>
      </dl>
      {draft && <div className={warning}><strong>评测裁判尚未锁定（草稿态）</strong> — 请先审阅 5 要素实验设计框架、输入可见性与评测裁判。锁定后永久不可改。{s.verifier_commit_sha&&<>（已采纳外部编写的裁判改动快照 <code>{s.verifier_commit_sha.slice(0,8)}</code>）</>}
        <div className={row+' mt-2'}>{edit('修订草稿','basic')}{entry}
          {!count(s)&&!s.leaderboard.length&&<Button compact variant="danger" aria-describedby={described} disabled={!!locked} title={locked} onClick={()=>setAction('delete')}>删除空草稿</Button>}
          <Button compact variant={urgent?'secondary':'primary'} aria-describedby={described} disabled={!!locked} title={locked} onClick={()=>setAction('lock')}>锁定评测裁判</Button>
        </div>{codingHint}</div>}
      {draft&&<VerifierPrecheck key={s.id+':'+s.verifier_sha256} task={task.id} series={s} disabled={readonly} onChecked={v=>{setChecked(v);refresh()}}/>}
      {archived && <div className={neutral}>该实验系列已归档（严格只读）。可查看和导出历史记录，不能再提交、复现或开启自动迭代。</div>}
      {(loop.enabled||loop.stop_reason)&&<div className={loop.enabled?green:neutral}>
        {loop.enabled?<><div className={row}><strong>有界自动迭代运行中</strong>
          {!count(s,inFlight)&&'构思下一轮中 · 目标与祖先前提已软锁'}
          <Button compact className="ml-auto" variant="danger" disabled={!!stop} title={stop} onClick={()=>setAction('stop')}>中止自动迭代</Button></div>
          {counts} · 连续无提升 {loop.consecutive_no_improve??0}/{loop.early_stop_no_improve} · 专属独立预算袋（不消耗旧聊天配额，用完即停）
        </>:<div className={row}><span className="min-w-0 flex-1">上次自动迭代已结束 · {loop.stop_reason}（{counts}）已产出结果与最佳基线已保留。</span>
          {!locked&&<Button compact variant="secondary" disabled={!!start} title={start} onClick={()=>setAction('start')}><RotateCcw size={13}/>重新开启</Button>}</div>}
        <Budget series={s}/>
      </div>}
      {coding.status&&cards.map(d=><CodingCard key={d.id} job={d} series={s} questions={questions(d)} version={task.control_version}
        status={coding.status!} secondary={urgent!==d} reason={readonly||coding.error||(active(d)?'':inProgressReason)} unavailable={unavailable}
        reasonId={!readonly&&coding.error?loadErrorId:undefined} onConflict={refresh} refresh={coding.refresh} retry={previous=>showCreate({previous})}/>)}
      <CodingHistory items={history} series={s}/>
      <Subtabs names={['指标榜单与运行详情（'+s.leaderboard.length+'）','实验设计框架'+(s.design_plan?'（5 要素）':'（早期兼容）'),'评测裁判源码 (verifier.py)',(s.asset_mounts===undefined?'只读输入清单（':'只读输入与挂载资产（')+total+(judge?' · 含真值':'')+'）']} current={tab} select={setTab}/>
      {tab===0&&<Board series={s} selected={selected?.id} choose={choose}/>}
      {tab===1&&<>
        <div className={row+' justify-between text-xs text-muted'}>每轮构思与导出均沿用此框架。{draft?edit('修订设计框架','design'):'已锁定只读（如需调整口径请新建系列）'}</div>
        {s.design_plan?<div className="grid gap-2.5 md:grid-cols-2">{designKeys.map((k,i)=>
          <div key={k} className={'rounded-xl border border-line bg-canvas px-3.5 py-3 '+(i===4?'col-span-full':'')}>
            <strong className="text-xs text-brand">{i+1}. {designLabels[k]}</strong>
            <p className="m-0 mt-1 text-[12.5px] leading-[1.65] whitespace-pre-wrap">{s.design_plan?.[k]}</p>
          </div>)}</div>:<div className={neutral}>早期存量系列未记录结构化设计框架，历史榜单、代码差异和导出不受影响。</div>}
        <div className={warning}><strong>关联地图节点 · 已排除方向 / 踩坑记录</strong>
          <p className="m-0 whitespace-pre-wrap">{s.ruled_out||'暂无已排除方向。可从舍弃或报错的轮次写入失败教训。'}</p></div>
        {draft&&<div className={row}>下一步审阅
          <Button variant="secondary" compact onClick={()=>setTab(3)}>核对输入可见性（{total-judge} 公开 · {judge} 仅裁判可见）</Button>
          <Button variant="secondary" compact onClick={()=>setTab(2)}>审阅评测裁判源码</Button></div>}
      </>}
      {tab===2&&<>
        <div className={row}>两阶段只读评测裁判{draft&&edit('编辑裁判脚本','verifier')}
          <Button compact variant="secondary" onClick={e=>open({id:'verifier:'+s.id,kind:'experiment_verifier',seriesId:s.id,label:'裁判 · '+s.title,
            script:s.verifier_script,endpoint:seriesPath(task.id,s.id),fullUrl:researchPath(task.id)+'?'+new URLSearchParams({tab:'experiments',branch:s.branch_id,series:s.id,view:'verifier'})},e.currentTarget)}>在右侧分栏展开</Button></div>
        <code className="text-xs text-muted">SHA256 · {s.verifier_sha256}</code><pre className={codeClass}>{s.verifier_script}</pre>
      </>}
      {tab===3&&<>
        <div className={row}>共 {s.input_manifest.length} 份冻结只读输入（{s.input_manifest.length-smallJudge} 份公开输入 · {smallJudge} 份仅裁判可见）{draft?edit('切换输入可见性','inputs'):'已冻结不可改'}</div>
        <div className={tableWrap}><table className={table}><thead><tr>{['文件名','可见性隔离','来源类型','版本','大小','SHA256'].map(k=><th key={k}>{k}</th>)}</tr></thead>
          <tbody>{s.input_manifest.map(f=><tr key={f.name}>
            <td>{f.name}</td><td>{f.visibility==='verifier_only'?<StatusPill tone="warning">仅裁判可见</StatusPill>:<StatusPill tone="success">公开输入</StatusPill>}</td>
            <td>{{source_body:'材料正文',source_original:'材料原件',knowledge_body:'知识正文',inline_json:'内联 JSON',inline_text:'内联文本'}[f.kind]}</td>
            <td>{f.version_id??'—'}</td><td>{f.bytes} 字节</td><td title={f.sha256}>{f.sha256.slice(0,12)}…</td>
          </tr>)}</tbody></table></div>
        <strong>挂载的数据与模型资产（{mounts.length}）</strong>
        {mounts.length?<div className={tableWrap}><table className={table}><thead><tr>{['容器内路径','可见性','原资产快照 / 指纹','当前状态'].map(k=><th key={k}>{k}</th>)}</tr></thead><tbody>
          {mounts.map(m=><tr key={m.alias}><td>./assets/{m.alias}</td><td>{m.visibility==='shared'?'公开输入':'仅裁判可见'}</td>
            <td>{m.asset_name_snapshot} · {categories52[m.asset_category]??'其他数据包'} · {m.storage_kind==='bundle'?'文件包':'单文件'}<br/><code title={m.asset_sha256}>{m.asset_sha256.slice(0,12)}</code>{m.current_size_bytes!=null&&' · '+bytes(m.current_size_bytes)}</td>
            <td>{m.current_status==='ready'?'就绪':m.current_status==='evicted'?<span className="text-[#80551d]">本地文件已清理，<Link to="/sources?tab=assets">去资产仓重新下载</Link></span>:<span className="text-muted">原资产已删除，保留历史快照</span>}</td></tr>)}</tbody></table></div>:'暂无挂载资产。'}
      </>}
    </section>
    {tab===0&&selected&&<div ref={runTarget} className="min-w-0 scroll-mt-3">
      <RunCard key={selected.id} {...controls} series={s} id={selected.id}/>
    </div>}
    {create&&enabled&&coding.status&&<CodingDialog task={task} series={s} status={coding.status}
      previous={create.previous} close={()=>showCreate(undefined)} reason={codingReason} reasonId={coding.error&&!locked?loadErrorId:undefined} onConflict={refresh} refresh={coding.refresh}/>}
    {action&&<ExperimentDialog codingError={coding.error} codingStatus={coding.error?undefined:coding.status} series={{...s,verifier_precheck:review}} task={task} action={action} focusSection={dialog?.focusSection} disabled={action==='start'?start:action==='archive'?archive:action==='stop'?stop:locked} onConflict={refresh}
      onClose={()=>setAction(undefined)} onSuccess={()=>{
        setAction(undefined);
        if(action==='lock') setTab(0);
        publishExperiment({task_id:task.id,branch_id:s.branch_id,series_id:s.id,status:action==='delete'?'deleted':action});
      }}/>}
  </div>
}
