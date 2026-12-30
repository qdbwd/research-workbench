import { checkLabel } from './VerifierPrecheck';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../shared/api/api';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { Button } from '../../shared/ui/Button';
import type { ResearchTask } from './api';
import { DraftFields, draftPatch, LoopFields, readLimits, type DraftSection } from './ExperimentForms';
import { designKeys, designLabels, execute, runPath, seriesPath, type Command, type Detail, type RunAction, type RunDetail } from './experimentApi';

import type { BridgeStatus } from './codingBridgeApi';
import { operationKey, modeName, profileName, runtimeErrorMessage, useCatalog } from './runtimeContract';
import { GpuNote } from './RuntimeFields';
import { CodeFiles } from './RuntimeRun';

const titles={
  edit:['修订实验系列草稿','保存草稿修订'],delete:['删除空草稿实验系列？','确认删除空草稿'],
  lock:['锁定评测裁判（不可逆）','确认锁定评测裁判'],archive:['归档实验系列（不可恢复）？','确认归档系列'],
  start:['开启有界自动迭代（签发独立预算袋）','签发独立预算袋并启动'],stop:['中止自动迭代','确认中止'],
  approve:['审阅实验提案','批准运行'],reject:['驳回实验提案','确认驳回提案'],cancel:['取消运行','确认取消运行'],
  review_verdict:['人工复核','采纳并更新最佳基线'],record_ruled_out:['写入节点已排除方向','写入研究地图'],
  acknowledge_stop:['确认已停（解锁交付）','确认已停止'],reproduce:['原样复现','创建复现运行'],
} as const;
export type SeriesAction=Exclude<keyof typeof titles,RunAction>;
export const codeClass='m-0 max-h-[280px] min-w-0 overflow-auto rounded-[10px] border border-line bg-canvas px-3 py-2.5 font-mono text-xs leading-[1.55] whitespace-pre';
export function Diff({text}:{text:string}){
  return <pre className={codeClass}>{text.split('\n').map((line,i)=><span key={i} className={'block whitespace-pre-wrap [overflow-wrap:anywhere] '+(
    line.startsWith('@@')?'bg-[#eff6ff] text-[#1d4ed8]':line.startsWith('+')?'bg-[#edf7f2] text-brand':line.startsWith('-')?'bg-[#fef2f2] text-danger':'text-control'
  )}>{line+'\n'}</span>)}</pre>
}
export function ExperimentDialog({codingStatus,codingError,task,series:s,run:r,action,focusSection,disabled='',rejectDisabled=disabled,onClose,onSuccess,onConflict}:{
  codingStatus?:BridgeStatus; codingError?:string; task:ResearchTask; series?:Detail; run?:RunDetail; action:keyof typeof titles; focusSection?:DraftSection; disabled?:string; rejectDisabled?:string;
  onClose:()=>void; onSuccess:(id?:string)=>void; onConflict:()=>void;
}){
  const catalog=useCatalog();
  const [snapshot]=useState(s);
  const form=useRef<HTMLFormElement>(null);
  const [busy,setBusy]=useState(false);
  const [full,setFull]=useState(false);
  const [error,setError]=useState('');
  const pending=useRef<{signature:string;id:string}|null>(null);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  const score=r?.metrics?.primary_value, best=s?.best_summary?.metrics?.primary_value;
  const keepReason=!r?.metrics?.constraints_passed?'本轮未通过全部硬约束。':
    score!=null && best!=null && (s?.metric_spec.direction==='maximize'?score<=best:score>=best)?'本轮主指标未优于当前最佳基线。':'';
  const judge=s?.input_manifest.filter(f=>f.visibility==='verifier_only').length??0;
  const [title,confirm]=titles[action];
  // 草稿没有独立修订号。收到远端修改时禁止在旧表单上锁定或覆盖新内容。
  const stale=s && snapshot && snapshot.status==='draft' && (s.status!=='draft' ||
    ['title','goal','metric_spec','design_plan','input_manifest','verifier_sha256','timeout_seconds','runtime_profile','verifier_mode','asset_mounts'].some(key=>
      JSON.stringify(snapshot[key as keyof Detail])!==JSON.stringify(s[key as keyof Detail])));
  const staleReason=stale?'草稿已更新，请关闭后重新审阅。':'';
  const blocked=staleReason||disabled;
  // 审批弹窗同时给出两种操作；任务暂停只阻止批准，不阻止收尾驳回。
  const rejectBlocked=staleReason||rejectDisabled;
  async function submit(choice?:'reject'|'discard'){
    if(!form.current || request.current || (choice==='reject'?rejectBlocked:blocked)) return;
    const values=new FormData(form.current);
    const reason=String(values.get('reason')??'').trim();
    setError('');
    try{
      let command:Command;
      if(r){
        if(['record_ruled_out','acknowledge_stop'].includes(action)&&!reason) throw new Error('请先填写说明。');
        const op=choice==='reject'?'reject':action as RunAction;
        command={url:runPath(task.id,r.id),body:{action:op,expected_revision_id:task.head.id,
          ...(op!=='approve' && reason && {reason}),...(op==='review_verdict' && {verdict_choice:choice==='discard'?'discard':'keep'})}};
      }else if(s){
        const url=seriesPath(task.id,s.id);
        if(action==='edit') command={url,method:'PATCH',body:draftPatch(s,values,catalog)};
        else if(action==='delete') command={url,method:'DELETE',body:{}};
        else if(action==='start'||action==='stop') command={url:url+'/auto-loop',body:{action,...(action==='start'&&readLimits(values,codingStatus))}};
        else command={url:url+'/'+action,body:{}};
      }else return;
      const signature=JSON.stringify([command,task.control_version]);
      const operationId=operationKey(pending,signature);
      const controller=new AbortController();
      request.current=controller;
      setBusy(true);
      const result=await execute(command,operationId,task.control_version,controller.signal);
      if(controller.signal.aborted) return;
      pending.current=null;
      onSuccess(action==='reproduce' && 'id' in result?result.id:undefined);
    }catch(e){
      if(request.current?.signal.aborted) return;
      if(e instanceof ApiError && e.status===409) onConflict();
      setError(runtimeErrorMessage(e));
    }finally{request.current=null;setBusy(false)}
  }
  const reasonLabel=action==='approve'?'拒绝理由（仅驳回提案时记录，可选）':action==='reject'?'驳回理由（可选）':
    action==='review_verdict'?'复核说明（可选）':action==='record_ruled_out'?'踩坑摘要（必填，最多 300 字）':action==='acknowledge_stop'?'核验说明（必填）':'';
  return <Dialog title={title} size={action==='edit'?'large':'medium'} busy={busy} onClose={onClose} footer={<>
    <div className="max-h-24 w-full overflow-auto [overflow-wrap:anywhere]"><ErrorBox message={error||blocked}/></div>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>返回</Button>
    {action==='approve' && <Button type="button" variant="danger" disabled={busy||!!rejectBlocked} title={rejectBlocked} onClick={()=>void submit('reject')}>驳回提案</Button>}
    {action==='review_verdict' && <Button type="button" variant="secondary" disabled={busy||!!blocked} onClick={()=>void submit('discard')}>舍弃</Button>}
    <Button type="button" variant={['delete','stop','reject','cancel'].includes(action)?'danger':'primary'}
      disabled={busy||!!blocked||(action==='review_verdict'&&!!keepReason)} title={blocked||(action==='review_verdict'?keepReason:'')}
      onClick={()=>void submit()}>{confirm}</Button>
  </>}>
    <form ref={form} onSubmit={e=>e.preventDefault()} className="grid min-w-0 gap-3 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
      {s && action==='edit' && <DraftFields series={s} focusSection={focusSection}/>}
      {s && action!=='edit' && <strong>系列 · {s.title}</strong>}
      {action==='delete' && '此草稿没有运行记录。删除后无法恢复，其他窗口的列表和节点统计也会同步更新。'}
      {action==='archive' && '此操作不可撤销。归档后系列移入已归档实验系列。设计框架、裁判、指标榜单、图表和导出能力完整保留，无法再提交、复现或开启自动迭代。'}
      {action==='lock' && s && <>
        <p className="m-0 text-xs text-control">科学性预审：{checkLabel(s.verifier_precheck,s.verifier_sha256)}。这不阻断人工审阅与锁定。</p>
        设计框架、输入可见性、指标护栏与裁判源码将永久只读。如需更换评测标准请新建实验系列。
        {s.design_plan?designKeys.map(k=><div key={k}>{designLabels[k]} · {s.design_plan?.[k]}</div>):'早期存量系列未记录结构化设计框架'}
        <span>{s.input_manifest.length-judge} 份公开输入 · {judge} 份仅裁判可见</span>
        <span>冻结运行环境：{profileName(catalog,s.runtime_profile)} · 裁判：{modeName(s.verifier_mode)}</span>
        <strong>冻结挂载清单（{s.asset_mounts?.length??0} 项）</strong>
        {(['shared','verifier_only'] as const).map(v=><span key={v}>{v==='shared'?'公开挂载':'仅裁判可见挂载'}：{s.asset_mounts?.filter(m=>m.visibility===v).map(m=>'./assets/'+m.alias).join('、')||'无'}</span>)}
        <span>裁判 SHA256 · {s.verifier_sha256}</span><pre className={codeClass}>{s.verifier_script}</pre>
      </>}
      {action==='start' && <LoopFields status={codingStatus} codingError={codingError}/>}
      {action==='stop' && '停止后续构思并取消在途实验，已产出结果与最佳基线完整保留。'}
      {r && <strong>{r.legacy?r.question:'第 '+r.iteration_no+' 轮 · '+r.hypothesis_delta}</strong>}
      {action==='approve' && r && <>
        批准后在断网沙箱运行，上限 {r.timeout_seconds} 秒。实验无法读取裁判及留出真值。
        <span>目标环境：{profileName(catalog,r.runtime_profile)} · 裁判：{modeName(r.verifier_mode)}</span><GpuNote profile={r.runtime_profile}/>
        <div className="flex gap-2"><Button type="button" compact variant="secondary" aria-pressed={!full} data-segment="" onClick={()=>setFull(false)}>代码差异</Button>
          <Button type="button" compact variant="secondary" aria-pressed={full} data-segment="" onClick={()=>setFull(true)}>{r.helper_files?.length?'代码文件（'+(1+r.helper_files.length)+'）':'完整脚本'}</Button></div>
        {full?<CodeFiles run={r}/>:!r.diff_against_id?<pre className={codeClass}>{r.experiment_script}</pre>:<Diff text={r.unified_diff||'脚本一致'}/>}
      </>}
      {action==='reject' && '驳回后本轮不会执行，提案记录将保留。'}
      {action==='cancel' && '本轮将被撤回，关联的自动迭代也会停止。'}
      {action==='review_verdict' && <>请按最新简报复核。实测 {score} · 最佳基线 {best??'无'} · {keepReason||'硬约束全部通过'}</>}
      {action==='record_ruled_out' && '教训会追加到目标节点的已排除方向，供后续实验参考。'}
      {action==='acknowledge_stop' && '请核实执行器及相关进程确已停止。确认后解除交付阻塞。'}
      {action==='reproduce' && '复用原脚本、已锁定裁判和输入，新建一轮待审批运行。历史结果不会被覆盖。'}
      {reasonLabel && <label className="grid gap-1">{reasonLabel}<textarea rows={3} name="reason" maxLength={action==='record_ruled_out'?300:4000}
        defaultValue={action==='record_ruled_out'?('第 '+r?.iteration_no+' 轮（'+r?.hypothesis_delta+'）：'+(r?.reason||'未通过验证')).slice(0,300):''}/></label>}
    </form>
  </Dialog>
}
