import { useId, useState } from 'react';
import { ArrowUpRight, ChevronDown, Sparkles } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import type { RunOutputCounts } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Markdown } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { briefFields } from '../research/ResearchBrief';
import { researchPath, researchPhases, type ResearchPhase } from '../research/api';
import { nodeStatuses } from '../research/mapApi';
import { BrowserScreenshotButton } from '../runs/BrowserScreenshotButton';
import { filePreview, screenshotPreview, sourcePreview, type OpenPreview, type PreviewTabSpec } from './preview/spec';

import { WebSnapshotsSection, type SnapshotBranch } from './WebSnapshotsSection';

type RunOutputs = {
  drafts: { id: string; title: string | null; status: string }[];
  deliveries: { id: string; name: string; bytes: number; url: string; view_url: string }[];
  captured_sources?: { id: string; version_id?: string | null; title: string; view_url: string; independently_saved: boolean }[];
  screenshots?: { id: string }[];
  published_documents?: { id: string; version_id: string; title: string }[];
  research_changes?: {
    task_id: string;
    branch_id: string;
    branch_name: string;
    map_updates: { revision_id: string; node_id: string; action: 'save' | 'remove'; question: string; status: keyof typeof nodeStatuses; reason: string }[];
    focus_updates: { revision_id: string; phase: ResearchPhase; filled_brief_fields: string[]; reason: string }[];
    delivery: { id: string; title: string; status: string; diagnosis_excerpt?: string } | null;
    experiments: { id: string; question: string; status: string }[];
  } | null;
};

const outputLabels: [Exclude<keyof RunOutputCounts, 'total'>, string][] = [
  ['research_deliveries', '份研发成果'], ['research_map_updates', '项地图变更'],
  ['research_focus_updates', '项简报与阶段更新'], ['research_experiments', '项实验'],
  ['drafts', '份知识草稿'], ['deliveries', '份交付文件'], ['captured_sources', '份采集资料'],
  ['web_snapshots', '份参考网页'], ['screenshots', '张网页截图'], ['published_documents', '篇已发布知识'],
];

const fieldNames: Record<string, string> = Object.fromEntries(briefFields.map(({ name, label }) => [name, label]));
const sectionClass = 'grid min-w-0 gap-2 rounded-xl border border-line bg-white p-3';
const pillClass = 'inline-flex w-fit rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand';
const textLink = 'button button-secondary button-compact text-xs';

export function RunOutputSummaryCard({ runId, counts, branch, showDetails = true, onOpenPreview }: {
  branch?: SnapshotBranch; runId: string; counts: RunOutputCounts; showDetails?: boolean; onOpenPreview?: OpenPreview;
}) {
  const panel = useId();
  const diagnosis = useId();
  const [open, setOpen] = useState(false);
  const [showDiagnosis, setShowDiagnosis] = useState(false);
  const [requested, setRequested] = useState(false);
  const [retry, setRetry] = useState(0);
  const endpoint = '/api/runs/' + encodeURIComponent(runId) + '/summary';
  const { data, loading, error: readError } = useResource<RunOutputs>(requested ? endpoint : null, counts.total + ':' + retry);
  if (!counts.total) return null;
  const task = data?.research_changes;
  const workbench = task ? researchPath(task.task_id) : null;
  const labels = outputLabels.filter(([key]) => (counts[key] ?? 0) > 0).map(([key, label]) => counts[key] + ' ' + label);

  function previewLink(path: string, label: string, spec?: PreviewTabSpec, className = textLink + ' ml-auto') {
    return <Link to={path} className={className} onClick={(event) => {
      if (!spec || !onOpenPreview || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      onOpenPreview(spec, event.currentTarget);
    }}>{label}</Link>;
  }

  function toggle() {
    setRequested(true);
    setOpen(!open);
  }

  return <section className="my-3 min-w-0 overflow-hidden rounded-xl border border-[#cde0d8] bg-[#f6faf8]" aria-label="本次产出与变更">
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Button type="button" className="button-secondary button-compact shrink-0 text-xs font-semibold text-brand" aria-expanded={open} aria-controls={panel} onClick={toggle}>
          <Sparkles size={13} aria-hidden="true" /> 本次产出与变更
        </Button>
        <span className="min-w-0 flex-1 truncate text-xs text-control" title={labels.join(' · ')}>{labels.join(' · ')}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {showDetails && <Link to={'/runs/' + encodeURIComponent(runId)} className={textLink}>任务详情 <ArrowUpRight size={12} aria-hidden="true" /></Link>}
        <Button type="button" title={open ? '收起产出' : '展开产出'} className="button-secondary button-compact text-xs text-brand"
          aria-expanded={open} aria-controls={panel} onClick={toggle}>
          {open ? '收起' : '展开'} <ChevronDown size={13} aria-hidden="true" className={open ? 'rotate-180' : ''} />
        </Button>
      </div>
    </div>
    <div id={panel} hidden={!open} className={open ? 'grid gap-2 border-t border-[#cde0d8] px-3 py-3' : undefined}>
      {open && !!counts.web_snapshots && <WebSnapshotsSection key={runId} runId={runId} branch={branch} open={onOpenPreview} />}
      {loading && !data && <p role="status" className="m-0 text-xs text-control">正在读取本次产出…</p>}
      <ErrorBox message={readError} />
      {readError && <Button className={textLink + ' justify-self-start'} onClick={() => setRetry(retry + 1)}>重试读取</Button>}
      {workbench && task?.delivery && <section data-pending={task.delivery.status === 'submitted'} className={sectionClass + ' data-[pending=true]:border-[#fde68a]'}>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={task.delivery.status === 'submitted' ? 'warning' : 'success'}>
            {task.delivery.status === 'submitted' ? '待验收成果' : '研发成果'}
          </StatusPill>
          <strong className="text-sm [overflow-wrap:anywhere]">{task.delivery.title}</strong>
          {task.delivery.diagnosis_excerpt && <Button type="button" variant="secondary" compact
            className="ml-auto text-xs" aria-expanded={showDiagnosis} aria-controls={diagnosis} onClick={() => setShowDiagnosis(!showDiagnosis)}>
            {showDiagnosis ? '收起简摘' : '预览简摘'} <ChevronDown size={13} aria-hidden="true" className={showDiagnosis ? 'rotate-180' : ''} />
          </Button>}
          {(() => {
            const id = encodeURIComponent(task.delivery.id);
            const fullUrl = `${workbench}?tab=deliveries&delivery=${id}`;
            return previewLink(fullUrl, onOpenPreview ? '查看成果' : task.delivery.status === 'submitted' ? '查看并验收 ↗' : '查看成果 ↗', {
              id: `research_delivery:${id}`, kind: 'research_delivery', label: task.delivery.title, fullUrl,
              endpoint: `/api/research-tasks/${encodeURIComponent(task.task_id)}/deliveries/${id}`,
            });
          })()}
        </div>
        {task.delivery.diagnosis_excerpt && <div id={diagnosis} hidden={!showDiagnosis}
          className="border-t border-line pt-2 text-xs text-control">
          <strong className="text-ink">核心诊断简摘</strong>
          {open && showDiagnosis && <div className="mt-1 [&>.markdown]:text-xs [&>.markdown]:leading-relaxed">
            <Markdown text={task.delivery.diagnosis_excerpt} />
          </div>}
        </div>}
      </section>}
      {workbench && !!task?.map_updates.length && <section className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={pillClass}>研究地图变更</span>
          <span className="text-xs text-control">分支 <code>{task.branch_name}</code> · {task.map_updates.length} 项</span>
          <Link className={textLink + ' ml-auto'} to={workbench + '?tab=map'}>打开研究地图 ↗</Link>
        </div>
        {task.map_updates.map((item) => <Link key={item.revision_id} to={workbench + '?tab=map&' + (
          item.action === 'remove' ? 'revision=' + encodeURIComponent(item.revision_id) : 'node=' + encodeURIComponent(item.node_id)
        )} className={textLink + ' min-w-0 flex-wrap justify-start text-left'}>
          <strong className="text-brand">{item.action === 'remove' ? '移除' : '保存'}</strong>
          <span className="min-w-0 [overflow-wrap:anywhere]">{item.question}</span>
          <span className="text-muted">{nodeStatuses[item.status] ?? item.status}</span>
          <ArrowUpRight size={12} className="ml-auto shrink-0" aria-hidden="true" />
        </Link>)}
      </section>}
      {workbench && !!task?.focus_updates.length && <section className={sectionClass}>
        {task.focus_updates.map((item) => <div className="flex flex-wrap items-center gap-2" key={item.revision_id}>
          <span className={pillClass}>简报与阶段</span>
          <span className="text-xs text-control">
            {researchPhases[item.phase] ?? item.phase}
            {item.filled_brief_fields.length > 0 && ' · 补全 ' + item.filled_brief_fields.map((field) => fieldNames[field] ?? field).join('、')}
          </span>
          <Link className={textLink + ' ml-auto'} to={workbench}>查看简报 ↗</Link>
        </div>)}
      </section>}
      {workbench && task?.experiments.map((item) => <section key={item.id} className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2"><span className={pillClass}>独立实验</span>
          <span className="text-xs text-control">{item.question}</span>
          {previewLink(workbench + '?tab=experiments&attempt=' + encodeURIComponent(item.id), '查看实验 ↗', {
            id: `research_experiment:${item.id}`, kind: 'research_experiment', label: item.question,
            endpoint: `/api/research-tasks/${encodeURIComponent(task.task_id)}/experiments/${encodeURIComponent(item.id)}`,
            fullUrl: workbench + '?tab=experiments&attempt=' + encodeURIComponent(item.id),
          })}
        </div>
      </section>)}
      {data?.captured_sources?.map((item) => <section key={item.id} className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2"><span className={pillClass}>采集资料</span><strong className="text-xs">{item.title}</strong>
          {previewLink(item.view_url, '查看正文', sourcePreview(item.id, item.title, item.view_url, item.version_id))}
        </div>
      </section>)}
      {!!data?.screenshots?.length && <section className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={pillClass}>网页截图</span>
          {data.screenshots.map((item) => {
            const spec = screenshotPreview(runId, item.id);
            return onOpenPreview ? <span key={item.id}>{previewLink(spec.fullUrl, '查看取证截图 (PNG)', spec)}</span>
              : <BrowserScreenshotButton key={item.id} runId={runId} artifactId={item.id} />;
          })}
        </div>
      </section>}
      {data?.drafts?.map((item) => <section key={item.id} className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2"><span className={pillClass}>知识草稿</span><strong className="text-sm">{item.title ?? '知识草稿'}</strong>
          {previewLink('/knowledge/reviews/' + encodeURIComponent(item.id), '审阅草稿 ↗', {
            id: `changeset:${item.id}`, kind: 'changeset', label: item.title ?? '知识草稿',
            endpoint: '/api/changesets/' + encodeURIComponent(item.id), fullUrl: '/knowledge/reviews/' + encodeURIComponent(item.id),
          })}
        </div>
      </section>)}
      {data?.deliveries?.map((item) => <section key={item.id} className={sectionClass}>
        <div className="flex flex-wrap items-center gap-2"><span className={pillClass}>交付文件</span>
          <strong className="font-mono text-xs [overflow-wrap:anywhere]">{item.name}</strong>
          <span className="text-[11px] text-muted">{(item.bytes / 1024).toFixed(1)} KiB</span>
          {previewLink(item.view_url, '在线预览', filePreview(item.view_url, item.name))}
          <a href={item.url} className={textLink} download>下载</a>
        </div>
      </section>)}
      {data?.published_documents?.map((item) => {
        const path = `/knowledge/${encodeURIComponent(item.id)}`;
        const version = encodeURIComponent(item.version_id);
        const fullUrl = `${path}?version=${version}`;
        return <section key={item.version_id} className={sectionClass}>
          <div className="flex flex-wrap items-center gap-2"><span className={pillClass}>已发布知识</span>
            <strong className="text-sm [overflow-wrap:anywhere]">{item.title}</strong>
            {previewLink(fullUrl, '查看知识', {
              id: `knowledge:${item.version_id}`, kind: 'knowledge', label: item.title,
              endpoint: `/api${path}?version_id=${version}`, fullUrl,
            })}
          </div>
        </section>;
      })}
    </div>
  </section>;
}
