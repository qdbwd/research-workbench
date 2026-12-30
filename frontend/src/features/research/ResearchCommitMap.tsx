import { visibleNodeExcerpts } from './mapApi';
import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FileText, FlaskConical, Map as MapIcon } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Markdown } from '../../shared/ui/components';
import { WorkbenchPanel } from '../../shared/ui/Workbench';
import {
  nodeStatuses,
  type MapComparison,
  type MapEvidence,
  type ResearchMap,
  type ResearchNode,
} from './mapApi';

const mapChanges: Record<string, string> = {
  added: '新增',
  removed: '删除',
  moved: '移动',
  conclusion: '结论',
  ruled_out: '已排除方向',
  status: '状态',
  evidence: '证据',
  description: '内容',
  modified: '有变更',
};

function statusPillClass(status: ResearchNode['status']) {
  if (status === 'resolved') return 'bg-[#eef5f2] text-brand border-[#cde0d8]';
  if (status === 'investigating') return 'bg-[#fef3c7] text-[#b45309] border-[#fde68a]';
  return 'bg-canvas text-control border-line';
}

/** 提取树卡片纯文本摘要：将 Markdown 链接 [label](url) 还原为可读文案，避免暴露长 UUID 路径。 */
function plainSummaryText(text?: string | null): string {
  if (!text) return '';
  return text
    .replace(/\[((?:\\[[\]]|[^\]\n])+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, (_, label: string) =>
      label.replace(/\\([[\]])/g, '$1'),
    )
    .replace(/\\([[\]])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 层级展开式卡片树画布：完整呈现长工程议题、状态徽章、结论摘要与证据计数，支持父节点折叠。 */
function ExperimentBadge({node,link}:{node:ResearchNode;link?:(id:string)=>string}) {
  const stats=node.experiment_summary;
  if(!link||!stats?.series_count) return null;
  const best=stats.best_metric && stats.best_value!=null?' · 最佳 '+stats.best_metric+'='+stats.best_value:'';
  return <Link to={link(node.id)} className="mt-1 inline-flex w-fit max-w-full items-center gap-1 rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand [overflow-wrap:anywhere]">
    <FlaskConical size={12} className="shrink-0"/>
    {stats.active_runs?'运行中 '+stats.active_runs+' · ':''}{stats.total_runs?stats.total_runs+' 轮':stats.series_count+' 个实验系列'}{best}
    {stats.best_delta!=null?' ('+(stats.best_delta>0?'+':'')+Number(stats.best_delta.toPrecision(4))+')':''}
  </Link>
}

export function ResearchMapCanvas({
  nodes,
  taskTitle,
  changes,
  selectedId,
  onSelect, experimentHref,
  className = '',
}: {
  nodes: ResearchNode[];
  taskTitle: string;
  changes: Map<string, string[]>;
  selectedId?: string;
  onSelect: (id: string) => void;
  experimentHref?: (id:string)=>string;
  className?: string;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const byParent = new Map<string | null, ResearchNode[]>();
  const idSet = new Set(nodes.map((node) => node.id));
  for (const node of nodes) {
    const parentKey = node.parent_id && idSet.has(node.parent_id) ? node.parent_id : null;
    byParent.set(parentKey, [...(byParent.get(parentKey) ?? []), node]);
  }
  const roots = byParent.get(null) ?? [];

  function toggleCollapse(id: string) {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function renderBranch(list: ResearchNode[], prefix: string): ReactNode {
    return list.map((node, index) => {
      const children = byParent.get(node.id) ?? [];
      const numberLabel = prefix ? `${prefix}.${index + 1}` : `${index + 1}`;
      const isSelected = selectedId === node.id;
      const isCollapsed = Boolean(collapsed[node.id]);
      const types = changes.get(node.id) ?? [];
      const isRemoved = types.includes('removed');
      const summary = plainSummaryText(node.conclusion) || plainSummaryText(node.criteria);
      const excerptCount = visibleNodeExcerpts(node).length;

      return (
        <div key={node.id} className="min-w-0">
          <div data-map-node={node.id}
            className={`group flex items-start gap-2 rounded-xl border px-3.5 py-3 transition-colors ${
              isSelected
                ? 'border-brand bg-[#eef5f2]'
                : isRemoved
                  ? 'border-[#f5c2c0] bg-[#fef2f2]/60 hover:border-[#eb9b97]'
                  : 'border-line bg-white hover:border-[#c5d6cf] hover:bg-canvas/40'
            }`}
          >
            {children.length > 0 ? (
              <button
                type="button"
                aria-label={isCollapsed ? `展开子议题：${node.question}` : `收起子议题：${node.question}`}
                aria-expanded={!isCollapsed}
                onClick={() => toggleCollapse(node.id)}
                className="mt-0.5 grid size-5 shrink-0 cursor-pointer place-items-center rounded-md border border-line bg-white text-muted hover:bg-black/5 hover:text-ink"
              >
                {isCollapsed ? (
                  <ChevronRight size={14} aria-hidden="true" />
                ) : (
                  <ChevronDown size={14} aria-hidden="true" />
                )}
              </button>
            ) : (
              <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand/35" aria-hidden="true" />
            )}

            <div className="min-w-0 flex-1"><button
              type="button"
              aria-pressed={isSelected}
              aria-label={[node.question, ...types.map((type) => mapChanges[type] ?? type)].join(' · ')}
              onClick={() => onSelect(node.id)}
              className="w-full min-w-0 cursor-pointer rounded-md border border-transparent bg-transparent p-0 text-left focus-visible:border-brand"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span
                  className={`text-sm font-semibold leading-snug [overflow-wrap:anywhere] ${
                    isRemoved ? 'text-danger line-through' : 'text-ink'
                  }`}
                >
                  <span className="mr-1.5 font-mono text-xs text-muted">{numberLabel}.</span>
                  {node.question}
                </span>
                <span className="flex shrink-0 flex-wrap items-center gap-1">
                  {types.map((type) => (
                    <span
                      key={type}
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        type === 'removed'
                          ? 'bg-[#fbeae8] text-danger'
                          : type === 'added'
                            ? 'bg-[#eef5f2] text-brand'
                            : 'bg-[#fef3c7] text-[#b45309]'
                      }`}
                    >
                      {mapChanges[type] ?? type}
                    </span>
                  ))}
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(node.status)}`}
                  >
                    {nodeStatuses[node.status]}
                  </span>
                </span>
              </div>

              {summary && (
                <p className="mt-1.5 mb-0 line-clamp-2 text-xs leading-relaxed text-muted">
                  {summary}
                </p>
              )}

              {(excerptCount > 0 || !node.required || children.length > 0 || node.linked_experiments?.length || node.linked_deliveries?.length) ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted">
                  {excerptCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-brand">
                      <FileText size={11} aria-hidden="true" /> {excerptCount} 条摘录与回执
                    </span>
                  )}
                  <MapNodeLinks node={node} />
                  {children.length > 0 && <span>{children.length} 个子议题</span>}
                  {!node.required && <span>可选探索</span>}
                </div>
              ) : null}
            </button><ExperimentBadge node={node} link={experimentHref}/></div>
          </div>

          {children.length > 0 && !isCollapsed && (
            <div className="mt-2.5 ml-4 grid gap-2.5 border-l-[1.5px] border-line pl-3.5">
              {renderBranch(children, numberLabel)}
            </div>
          )}
        </div>
      );
    });
  }

  return (
    <section
      className={'scrollbar-subtle max-h-[68vh] min-w-0 overflow-auto ' + className}
      aria-label="研发地图"
      tabIndex={0}
    >
      {roots.length > 0 ? (
        <div className="grid gap-2.5">{renderBranch(roots, '')}</div>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line bg-canvas/60 px-6 py-10 text-center">
          <span className="mb-2.5 grid size-10 place-items-center rounded-full bg-white text-brand shadow-xs">
            <MapIcon size={18} aria-hidden="true" />
          </span>
          <p className="m-0 text-sm font-medium text-ink" title={taskTitle}>
            研究地图还没有主题。
          </p>
          <p className="mt-1 mb-0 max-w-md text-xs leading-relaxed text-muted">
            在研发对话中推进调研即可自动拆解多层研究议题，或点击「+ 新增主题」手动添加首个议题。
          </p>
        </div>
      )}
    </section>
  );
}

function MapNodeLinks({ node }: { node: ResearchNode }) {
  return <>
    {!!node.linked_deliveries?.length && <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-brand">已入成果</span>}
    {!!node.linked_experiments?.length && <span className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2 py-0.5 text-control">
      <FlaskConical size={12} aria-hidden="true" /> {node.linked_experiments.length} 项实验</span>}
  </>;
}

export function ResearchMapGraph({ nodes, taskTitle, changes, selectedId, onSelect, experimentHref }: {
  nodes: ResearchNode[];
  taskTitle: string;
  changes: Map<string, string[]>;
  selectedId?: string;
  onSelect: (id: string) => void;
  experimentHref?: (id:string)=>string;
}) {
  const ids = new Set(nodes.map(({ id }) => id));
  const byParent = new Map<string | null, ResearchNode[]>();
  for (const node of nodes) {
    const parent = node.parent_id && ids.has(node.parent_id) ? node.parent_id : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), node]);
  }
  function branch(parent: string | null): ReactNode {
    return byParent.get(parent)?.map((node) =>
      <li key={node.id} data-map-node={node.id} className="grid min-w-0 gap-2">
        <button type="button" aria-pressed={selectedId === node.id}
          className={'flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl border p-3 text-left '
            + (selectedId === node.id ? 'border-brand bg-[#eef5f2] ring-1 ring-brand' : 'border-line bg-white hover:border-brand')}
          onClick={() => onSelect(node.id)}>
          <span className="grid min-w-0 gap-1">
            <span className="flex flex-wrap items-center gap-1 text-[11px]">
              <span className={'rounded-full border px-2 py-0.5 ' + statusPillClass(node.status)}>{nodeStatuses[node.status]}</span>
              <MapNodeLinks node={node} />
              {(changes.get(node.id) ?? []).map((change) => <span key={change}
                className="rounded-full border border-line bg-canvas px-2 py-0.5">{mapChanges[change] ?? change}</span>)}
            </span>
            <strong className="text-sm [overflow-wrap:anywhere]">{node.question}</strong>
          </span>
          <span aria-hidden="true" className="shrink-0 text-xs text-brand">查看 →</span>
        </button>
        {experimentHref && node.linked_experiments?.length ? <Link className="text-xs text-brand" to={experimentHref(node.id)}>查看关联实验 ↗</Link> : null}
        {byParent.has(node.id) && <ul className="m-0 grid min-w-0 list-none gap-2 border-l border-[#cde0d8] pl-2 md:ml-2 md:pl-4">{branch(node.id)}</ul>}
      </li>);
  }
  const required = nodes.filter((node) => node.required);
  const resolved = required.filter((node) => node.status === 'resolved').length;
  const linked = nodes.filter((node) => node.linked_deliveries?.length).length;
  const withExperiments = nodes.filter((node) => node.experiment_summary?.series_count || node.linked_experiments?.length).length;
  return <section className="scrollbar-subtle max-h-[68vh] min-w-0 overflow-auto rounded-xl border border-line bg-canvas p-4 md:p-5" aria-label="研究拓扑导图">
    <div className="mb-3 flex flex-wrap justify-between gap-2 text-xs text-muted">
      <span>轻量研究拓扑导图 · 点击节点查看详情</span>
      <span className="font-mono">根节点 → {nodes.length} 子议题（{linked} 已入成果 · {withExperiments} 含实验）</span>
    </div>
    <div className="flex min-w-0 flex-col gap-3 py-2 md:flex-row md:items-center md:gap-6">
      <div className="min-w-0 shrink-0 rounded-xl border-2 border-brand bg-white p-3 shadow-xs md:w-52">
        <div className="text-[11px] font-semibold text-brand">研究总目标</div>
        <div className="mt-1 text-[12.5px] font-semibold [overflow-wrap:anywhere]">{taskTitle}</div>
        <div className="mt-1 text-[11px] text-muted">必答 {resolved}/{required.length} 已解决</div>
      </div>
      {nodes.length > 0
        ? <ul className="m-0 grid min-w-0 flex-1 list-none gap-3 border-t-2 border-[#cde0d8] pt-3 md:border-t-0 md:border-l-2 md:pt-0 md:pl-6">{branch(null)}</ul>
        : <p className="m-0 text-xs text-muted">研究地图还没有主题。</p>}
    </div>
  </section>;

}

export type CommitNodeActions = (
  before: ResearchNode | undefined,
  after: ResearchNode | undefined,
) => ReactNode;

export function ResearchCommitMap({
  map,
  taskTitle,
  difference,
  nodeActions,
  renderEvidence,
}: {
  map: ResearchMap;
  taskTitle: string;
  difference?: MapComparison;
  nodeActions?: CommitNodeActions;
  renderEvidence?: (item: MapEvidence) => ReactNode;
}) {
  const [selected, setSelected] = useState<string>();
  const nodes = new Map(map.nodes.map((node) => [node.id, node]));
  for (const node of difference?.before.nodes ?? []) {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  }
  const all = [...nodes.values()];
  const changes = new Map(difference?.changes.map(({ id, types }) => [id, types]));
  const focused =
    (selected && nodes.get(selected)) ||
    nodes.get(difference?.changes[0]?.id ?? '') ||
    all[0];
  const earlier = difference?.before.nodes.find((node) => node.id === focused?.id);

  return (
    <WorkbenchPanel title={difference ? '地图变更' : '固定研发地图'}>
      <ResearchMapCanvas
        nodes={all}
        taskTitle={taskTitle}
        changes={changes}
        selectedId={focused?.id}
        onSelect={setSelected}
      />
      {focused && (
        <div className="mt-4 grid gap-2 rounded-xl border border-[#eef0f2] bg-canvas/50 p-4 text-sm">
          <h3 className="m-0 text-sm font-semibold text-ink [overflow-wrap:anywhere]">
            {focused.question}
          </h3>
          <p className="m-0 text-xs text-muted">
            {[
              nodeStatuses[focused.status],
              ...(changes.get(focused.id) ?? []).map((type) => mapChanges[type] ?? type),
            ].join(' · ')}
          </p>
          {earlier?.conclusion && earlier.conclusion !== focused.conclusion && (
            <p className="m-0 whitespace-pre-wrap text-xs text-control">
              此前结论 · {earlier.conclusion}
            </p>
          )}
          <p className="m-0 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
            {focused.conclusion || '暂无结论'}
          </p>
          {focused.criteria && (
            <p className="m-0 whitespace-pre-wrap text-xs text-control [overflow-wrap:anywhere]">
              解决标准 · {focused.criteria}
            </p>
          )}
          {focused.ruled_out && <div className="rounded-lg border border-[#eed7ab] bg-[#fef8ec] p-2 text-xs text-[#80551d] whitespace-pre-wrap [overflow-wrap:anywhere]">
            <strong>已排除方向 / 踩坑记录</strong><p className="mt-1 mb-0">{focused.ruled_out}</p>
          </div>}
          {focused.reason && (
            <p className="m-0 whitespace-pre-wrap text-xs text-control">{focused.reason}</p>
          )}
          {focused.details && <Markdown text={focused.details} />}
          {focused.evidence
            .filter((item) => item.available && Boolean(item.url))
            .map((item) =>
              renderEvidence ? (
                renderEvidence(item)
              ) : (
                <Link key={item.id} to={item.url!} target="_blank" rel="noreferrer" className="text-xs">
                  {item.title ?? '查看摘录'}
                </Link>
              ),
            )}
          {nodeActions?.(earlier, map.nodes.find((node) => node.id === focused.id))}
        </div>
      )}
    </WorkbenchPanel>
  );
}
