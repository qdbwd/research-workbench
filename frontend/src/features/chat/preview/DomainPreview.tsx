import type { ChangeSet, Knowledge } from '../../../shared/types/types';
import { Empty, Markdown } from '../../../shared/ui/components';
import { ResearchExperimentResult, type ResearchExperimentAttempt } from '../../research/ResearchExperimentsPage';
import { PreviewTitle } from './GenericPreview';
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
      return <PreviewResource<Knowledge> endpoint={spec.endpoint}>{(document) => document.deleted_at
        ? <Empty title="这篇知识文档已删除" />
        : <>
          <PreviewTitle>{document.title}</PreviewTitle>
          <p className="mt-0 text-xs text-control">版本 {document.version}</p>
          <Markdown text={document.body} onOpenEvidence={actions?.openEvidence} onOpenFile={actions?.openFile} />
        </>}</PreviewResource>;
    case 'research_delivery':
      return <PreviewResource<ResearchDelivery> endpoint={spec.endpoint}>{({ content }) => <>
        <PreviewTitle>{content.title}</PreviewTitle>
        {([['核心诊断', content.diagnosis], ['落地建议', content.recommendations],
          ['已知局限与二期延伸方向', content.limitations]] as const).map(([name, value]) => value && <section key={name}>
          <h3 className="mb-1 text-sm font-semibold">{name}</h3>
          <Markdown text={value} onOpenEvidence={actions?.openEvidence} onOpenFile={actions?.openFile} />
        </section>)}
      </>}</PreviewResource>;
    case 'research_experiment':
      return <PreviewResource<ResearchExperimentAttempt> endpoint={spec.endpoint}>{(experiment) => <>
          <PreviewTitle>{experiment.question}</PreviewTitle>
          <p className="text-sm text-control">{experiment.hypothesis}</p>
          {experiment.reason && <p className="text-sm text-control">{experiment.reason}</p>}
          {experiment.result ? <ResearchExperimentResult result={experiment.result} status={experiment.status} />
            : <Empty title="暂无实验指标" />}
        </>}</PreviewResource>;
    default:
      return null;
  }
}
