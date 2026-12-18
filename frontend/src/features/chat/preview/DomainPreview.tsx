import { request } from '../../../shared/auth/auth';
import { VersionNotice } from '../../../shared/ui/VersionActions';
import type { ChangeSet, Knowledge } from '../../../shared/types/types';
import { Empty, Markdown } from '../../../shared/ui/components';
import { useEffect, useState } from 'react';
import { ResearchExperimentResult } from '../../research/ExperimentResult';
import { verdicts, type Attempt } from '../../research/experimentApi';
import { DocumentReader } from '../../../shared/ui/DocumentReader';
import { GenericPreview, PreviewTitle } from './GenericPreview';
import type { PreviewActions } from './PreviewPane';
import { PreviewResource } from './PreviewResource';
import type { PreviewTabSpec } from './spec';

type ResearchDelivery = { content: { title: string; diagnosis: string; recommendations: string; limitations: string } };

function changeTitle(draft: ChangeSet, documentId: string, fallback: string) {
  return draft.operations.find((operation) => operation.document_id === documentId)?.title
    ?? draft.after?.[documentId]?.title
    ?? draft.before[documentId]?.title
    ?? fallback;
}

function TextArtifact({endpoint}:{endpoint:string}){
  const [content,setContent]=useState('正在读取…');
  useEffect(()=>{
    const controller=new AbortController();
    void request(endpoint,{signal:controller.signal}).then(async response=>{
      if(!response.ok) throw new Error();
      const text=await response.text();
      if(!controller.signal.aborted) setContent(text);
    }).catch(()=>{if(!controller.signal.aborted) setContent('未能读取实验产物。')});
    return ()=>controller.abort();
  },[endpoint]);
  return <pre className="overflow-auto whitespace-pre-wrap text-xs">{content}</pre>;
}

export function renderDomainPreview(spec: PreviewTabSpec, actions?: PreviewActions) {
  switch (spec.kind) {
    case 'changeset':
      return <PreviewResource<ChangeSet> endpoint={spec.endpoint}>{(draft) => <>
        <PreviewTitle>{draft.operations[0]?.title ?? (draft.differences[0] ? changeTitle(draft, draft.differences[0].document_id, spec.label) : spec.label)}</PreviewTitle>
        {draft.requires_impact_confirmation && <p className="rounded-lg border border-[#eed7ab] bg-[#fef8ec] px-3 py-2 text-sm text-[#8a5a18]">
          此草稿包含结构性变更，请在完整审阅页确认影响后发布。
        </p>}
        {draft.content_removed && <Empty title="草稿正文已清理" />}
        {draft.differences.map(({ document_id, diff }) => <section key={document_id} className="mb-3 overflow-hidden rounded-[10px] border border-line">
          <h3 className="m-0 border-b border-line bg-canvas px-2.5 py-1.5 text-xs font-semibold">{changeTitle(draft, document_id, spec.label)}</h3>
          {diff ? <pre className="m-0 whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere]">
            {diff.trimEnd().split('\n').map((line, number) => <span key={number} className={`block px-2.5 ${
              line.startsWith('+') ? 'bg-[#edf7f2] text-brand' : line.startsWith('-') ? 'bg-[#fdf2f2] text-danger' : 'text-control'
            }`}>{line}</span>)}
          </pre> : <p className="m-0 px-2.5 py-2 text-xs text-control">正文无差异</p>}
        </section>)}
      </>}</PreviewResource>;
    case 'knowledge':
      return <PreviewResource<Knowledge> asset="knowledge" endpoint={spec.endpoint}>{(document) => <>
          <VersionNotice item={document} />
          <PreviewTitle>{document.title}</PreviewTitle>
          <p className="mt-0 text-xs text-control">版本 {document.version}</p>
          <Markdown text={document.body} onOpenFile={actions?.openFile} />
        </>}</PreviewResource>;
    case 'research_delivery':
      return <PreviewResource<ResearchDelivery> endpoint={spec.endpoint}>{({ content }) => <>
        <PreviewTitle>{content.title}</PreviewTitle>
        {([['核心诊断', content.diagnosis], ['落地建议', content.recommendations],
          ['已知局限与二期延伸方向', content.limitations]] as const).map(([name, value]) => value && <section key={name}>
          <h3 className="mb-1 text-sm font-semibold">{name}</h3>
          <Markdown text={value} onOpenFile={actions?.openFile} />
        </section>)}
      </>}</PreviewResource>;
    case 'experiment_script':
    case 'experiment_verifier': {
      const show=(body?:string|null)=>body ? <DocumentReader text={body} line={spec.line} endLine={spec.endLine} onOpenFile={actions?.openFile}/> : <Empty title="脚本正文暂不可用"/>;
      return spec.script!==undefined?show(spec.script):<PreviewResource<{verifier_script?:string;experiment_script?:string}> endpoint={spec.endpoint}>{data=>show(spec.kind==='experiment_script'?data.experiment_script:data.verifier_script)}</PreviewResource>;
    }
    case 'experiment_artifact':
      return spec.image?<GenericPreview spec={{...spec,kind:'image'}}/>:<TextArtifact endpoint={spec.endpoint}/>;
    case 'research_experiment':
      return <PreviewResource<Attempt> endpoint={spec.endpoint}>{(experiment) => <>
          <PreviewTitle>{experiment.question || '第 '+experiment.iteration_no+' 轮实验'}</PreviewTitle>
          <p className="text-sm text-control">{experiment.hypothesis_delta||experiment.hypothesis}</p>
          {experiment.reason && <p className="text-sm text-control">{experiment.reason}</p>}
          {experiment.verdict && <strong>{verdicts[experiment.verdict]}</strong>}
          {experiment.metrics && <div className="grid gap-1 text-sm">
            主指标 · {experiment.metrics.primary_value}
            <span>硬约束 · {experiment.metrics.constraints_passed?'全部通过':'超标 '+experiment.metrics.failed_constraints.map(c=>c.metric).join('、')}</span>
            {Object.entries(experiment.metrics.values).map(([k,v])=><span key={k}>{k} = {v}</span>)}
          </div>}
          {experiment.artifacts?.map(a=><a key={a.name} className="block text-sm" download={a.name}
            href={spec.endpoint+'/artifacts/'+encodeURIComponent(a.name)}>下载 {a.name}</a>)}
          {experiment.result ? <ResearchExperimentResult result={experiment.result} status={experiment.status} />
            : !experiment.metrics && <Empty title="暂无实验指标" />}
        </>}</PreviewResource>;
    default:
      return null;
  }
}
