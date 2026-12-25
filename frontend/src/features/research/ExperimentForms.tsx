import { useEffect, useId, useRef, useState } from 'react';
import { Switch } from '../../shared/ui/Switch';
import { AgentSelect, ModelField, SystemLink } from './CodingFields';
import { blocked, preferred, type Agent, type BridgeStatus } from './codingBridgeApi';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { designKeys, designLabels, deriveGrantBudgets, formatDurationSec, parseInteger,
  type Design, type Detail, type Patch, type Visibility } from './experimentApi';

import { RuntimeFields, AssetFields } from './RuntimeFields';
import { type Catalog, type Mode, type CheckedMount, mountsInput, mountProblem } from './runtimeContract';

const value = (form:FormData,name:string)=>String(form.get(name)??'').trim();
export function draftPatch(series:Detail, form:FormData, catalog:Catalog|null=null):Patch {
  const title=value(form,'title'), goal=value(form,'goal'), primary_metric=value(form,'primary');
  if(!title || !goal || !primary_metric) throw new Error('请填写系列标题、验证目标和主指标名称。');
  const profile=value(form,'runtime_profile')||series.runtime_profile||'cpu-lite';
  const p=catalog?.profiles?.find(x=>x.id===profile);
  if(profile!==(series.runtime_profile??'cpu-lite') && p?.availability!=='ready')throw new Error('请选择当前就绪的运行环境。');
  const timeout_seconds=parseInteger(value(form,'timeout'),p?.min_timeout_seconds??1,p?.max_timeout_seconds??Math.max(120,series.timeout_seconds),'单轮硬超时');
  const seed=parseInteger(value(form,'seed'),0,4294967295,'随机种子');
  const verifier_script=String(form.get('verifier')??'');
  if(!verifier_script.trim()) throw new Error('评测裁判源码不能为空。');
  const patch:Patch={};
  if(profile!==(series.runtime_profile??'cpu-lite'))patch.runtime_profile=profile;
  const mode=value(form,'verifier_mode')||series.verifier_mode||'cpu-lite';
  if(profile==='cpu-lite'&&mode!=='cpu-lite')throw new Error('轻量环境只支持轻量裁判模式。');
  if(mode!==(series.verifier_mode??'cpu-lite'))patch.verifier_mode=mode as Mode;
  if(form.has('asset_mounts')){
    const rows:CheckedMount[]=JSON.parse(value(form,'asset_mounts'));const problem=mountProblem(rows);
    if(problem)throw new Error(problem);
    if(JSON.stringify(mountsInput(rows))!==JSON.stringify(mountsInput(series.asset_mounts)))patch.asset_mounts=mountsInput(rows);
  }
  if(title!==series.title) patch.title=title;
  if(goal!==series.goal) patch.goal=goal;
  if(timeout_seconds!==series.timeout_seconds || patch.runtime_profile) patch.timeout_seconds=timeout_seconds;
  if(verifier_script!==series.verifier_script) patch.verifier_script=verifier_script;
  if(series.design_plan || designKeys.some(k=>value(form,k))){
    const plan={} as Design;
    for(const key of designKeys){
      const text=value(form,key);
      if(Array.from(text).length<10 || Array.from(text).length>1500) throw new Error(designLabels[key]+'须填写 10 至 1500 字。');
      plan[key]=text;
    }
    if(designKeys.some(k=>plan[k]!==series.design_plan?.[k])) patch.design_plan=plan;
  }
  const constraints=form.getAll('metric').map((name,index)=>{
    const metric=String(name).trim();
    const raw=String(form.getAll('limit')[index]??'').trim();
    if(!metric || !raw || !Number.isFinite(Number(raw))) throw new Error('请完善第 '+(index+1)+' 条硬约束的指标名与合法数值。');
    return {metric, op:form.getAll('op')[index] as Detail['metric_spec']['constraints'][number]['op'],value:Number(raw)};
  });
  const metric_spec={primary_metric,direction:value(form,'direction') as Detail['metric_spec']['direction'],constraints,seed};
  // 数据库返回的对象键顺序不固定；只比较指标语义，不回写未修改的约束。
  const before=series.metric_spec;
  const changed=constraints.length!==before.constraints.length || constraints.some(({metric,op,value},i)=>{
    const old=before.constraints[i];
    return metric!==old.metric || op!==old.op || value!==old.value;
  });
  if(primary_metric!==before.primary_metric || metric_spec.direction!==before.direction || seed!==before.seed || changed){
    patch.metric_spec=metric_spec;
  }
  const changes=series.input_manifest.flatMap((file,i)=>{
    const visibility=value(form,'file'+i) as Visibility;
    return visibility && visibility!==file.visibility ? [[file.name,visibility]] : [];
  });
  if(changes.length) patch.input_visibilities=Object.fromEntries(changes);
  if(!Object.keys(patch).length) throw new Error('请至少修改一项内容。');
  return patch;
}
export type DraftSection='basic'|'design'|'inputs'|'verifier';
export function DraftFields({series:s,focusSection='basic'}:{series:Detail;focusSection?:DraftSection}){
  const [rows,setRows]=useState(()=>s.metric_spec.constraints.map((c,i)=>({...c,id:String(i),value:String(c.value)})));
  const target=useRef<HTMLHeadingElement>(null);
  const verifierId=useId();
  useEffect(()=>{
    if(focusSection==='basic') return;
    // 等外层原生弹窗打开后再滚动，避免其初始自动聚焦覆盖入口定位。
    const frame=requestAnimationFrame(()=>{
      target.current?.scrollIntoView?.({block:'start'});
      target.current?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[focusSection]);
  function heading(section:DraftSection,label:string,id?:string){
    const highlighted=section!=='basic'&&section===focusSection;
    return <h3 id={id} ref={highlighted?target:undefined} tabIndex={highlighted?-1:undefined}
      className={'m-0 scroll-mt-2 text-[13px] font-semibold'+(highlighted?' rounded-md bg-[#eef5f2] px-2 py-1 text-brand outline-none':'')}>{label}</h3>;
  }
  return <div className="grid min-w-0 gap-3 [&_label]:grid [&_label]:min-w-0 [&_label]:gap-1 [&_input]:w-full [&_textarea]:w-full">
    {heading('basic','1. 基本信息与单轮超时')}
    <label>系列标题<input name="title" defaultValue={s.title} maxLength={200}/></label>
    <label>验证目标<textarea name="goal" defaultValue={s.goal} maxLength={6000} rows={2}/></label>
    <RuntimeFields series={s}/>
    {heading('design','2. 实验设计框架（5 要素，每项 10–1500 字）')}
    {!s.design_plan && <span>早期系列可全部留空。补充框架时请填齐五项。</span>}
    <div className="grid gap-3 md:grid-cols-2">{designKeys.map(k=><label key={k} className={k==='verifier_checks'?'col-span-full':''}>
      {designLabels[k]}<textarea name={k} rows={3} defaultValue={s.design_plan?.[k]} maxLength={1500}/>
    </label>)}</div>
    {heading('inputs','3. 输入可见性隔离')}
    <div className="grid max-h-56 gap-2 overflow-auto">{s.input_manifest.map((file,i)=><div key={file.name} className="flex flex-wrap items-center justify-between gap-2">
      {file.name}<Select name={'file'+i} aria-label={file.name+' 可见性'} defaultValue={file.visibility}>
        <Select.Option value="shared">公开输入</Select.Option><Select.Option value="verifier_only">仅裁判可见</Select.Option>
      </Select>
    </div>)}{!s.input_manifest.length && '本系列暂无冻结输入文件。'}</div>
    <AssetFields series={s}/>
    <strong>4. 主优化指标与硬约束护栏</strong>
    <div className="grid gap-3 md:grid-cols-3">
      <label>主指标名称<input name="primary" defaultValue={s.metric_spec.primary_metric} maxLength={100}/></label>
      <label>优化方向<Select name="direction" aria-label="优化方向" defaultValue={s.metric_spec.direction}>
        <Select.Option value="maximize">最大化 ↑</Select.Option><Select.Option value="minimize">最小化 ↓</Select.Option>
      </Select></label>
      <label>随机种子<input type="number" name="seed" defaultValue={s.metric_spec.seed}/></label>
    </div>
    <div className="grid max-h-60 gap-2 overflow-auto">{rows.map((row,i)=><div key={row.id} className="grid items-center gap-2 md:grid-cols-[minmax(0,1.4fr)_auto_minmax(0,1fr)_auto]">
      <input name="metric" aria-label={'约束指标 '+(i+1)} defaultValue={row.metric} maxLength={100}/>
      <Select name="op" aria-label={'约束关系 '+(i+1)} defaultValue={row.op}>{['<=','>=','<','>','=='].map(op=><Select.Option key={op} value={op}>{op}</Select.Option>)}</Select>
      <input name="limit" type="number" step="any" aria-label={'约束值 '+(i+1)} defaultValue={row.value}/>
      <Button type="button" variant="secondary" compact onClick={()=>setRows(rows.filter(r=>r!==row))}>移除</Button>
    </div>)}</div>
    <Button type="button" className="justify-self-start" variant="secondary" compact disabled={rows.length>=64}
      onClick={()=>setRows([...rows,{id:crypto.randomUUID(),metric:'',op:'<=',value:''}])}>+ 添加硬约束</Button>
    <div className="grid min-w-0 gap-1">
      {heading('verifier','5. 评测裁判源码 (verifier.py)',verifierId)}
      <span id={verifierId+'-hint'} className="text-xs text-muted">保存前自动检查语法与跨阶段导入。</span>
      <textarea className="font-mono text-xs" name="verifier" aria-labelledby={verifierId} aria-describedby={verifierId+'-hint'}
        spellCheck={false} defaultValue={s.verifier_script} rows={10}/>
    </div>
  </div>
}
const options=[
  ['max_valid_runs','最大有效轮数',1,5,3],['max_total_executions','总执行硬上限',1,8,6],
  ['max_crash_retries_per_step','单步报错自动修错',0,2,2],['early_stop_no_improve','连续无提升早停',1,3,2],
] as const;
export function readLimits(form:FormData,status?:BridgeStatus){
  const agent=value(form,'external_agent') as Agent, model=value(form,'external_model');
  const allow_external_coding=form.has('external_agent');
  if(allow_external_coding && blocked(status,agent)) throw new Error(blocked(status,agent));
  return {...Object.fromEntries(options.map(([key,label,min,max])=>[key,parseInteger(value(form,key),min,max,label)])),
    allow_external_coding,...(allow_external_coding&&{external_agent:agent,...(model&&{external_model:model})})};
}
export function LoopFields({status,codingError}:{status?:BridgeStatus;codingError?:string}){
  const [on,setOn]=useState(false),[model,setModel]=useState('');
  const [chosen,choose]=useState<Agent>();
  const b=status?.bridge,agent=chosen??(b?preferred(b):'antigravity');
  const reason=codingError||(status===undefined?'正在检查本机编码连接器状态…':blocked(status)),id=useId();
  const [total,setTotal]=useState(6);
  const limits=deriveGrantBudgets(total);
  return <>
    本次将签发专属独立预算袋，不消耗旧聊天配额，用完即停。迭代期间禁止联网搜索，目标与祖先节点的前提将临时锁定。
    <div className="grid gap-3 md:grid-cols-2">{options.map(([key,label,min,max,initial])=>
      <label className="grid gap-1" key={key}>{label}（{min}–{max}）
        <input name={key} type="number" min={min} max={max} defaultValue={initial}
          onChange={e=>{if(key==='max_total_executions') setTotal(Number(e.target.value))}}/>
      </label>)}</div>
    <strong>本次独立预算袋上限</strong>
    {Number.isInteger(total)&&total>=1&&total<=8?<div className="flex flex-wrap gap-2">
      <StatusPill tone="success">模型请求 ≤ {limits.model_requests} 次</StatusPill>
      <StatusPill tone="success">工具调用 ≤ {limits.tool_calls} 次</StatusPill>
      <StatusPill tone="success">活跃时间 ≤ {formatDurationSec(limits.active_seconds)}</StatusPill>
      <StatusPill>在线搜索 = 0 次</StatusPill>
    </div>:'请填写有效的总执行次数。'}
    {status?.feature_enabled!==false&&<div className="grid gap-2 border-t border-line pt-3">
      <Switch checked={on} disabled={!!reason&&!on} aria-describedby={id} onChange={setOn}>允许外部编程智能体参与自动迭代</Switch>
      <div id={id} className="text-xs text-muted">{reason?<>{reason} {status&&!codingError&&<SystemLink/>}</>:'默认关闭。开启后每轮可自动委派本机工具编写候选代码并送断网评测。遇断线、待你拍板或动作确认时停止自动迭代。'}</div>
      {on&&<><input type="hidden" name="external_agent" value={agent}/><input type="hidden" name="external_model" value={model}/>
        <div className="grid gap-3 md:grid-cols-2">{b&&<AgentSelect label="自动迭代所用外部工具" value={agent} bridge={b} onChange={choose}/>}
          <ModelField value={model} onChange={setModel}/></div></>}
    </div>}
  </>
}
