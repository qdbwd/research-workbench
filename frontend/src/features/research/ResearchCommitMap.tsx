import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FileText, Map as MapIcon } from 'lucide-react';
import { Link } from 'react-router-dom';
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
  status: '状态',
  evidence: '证据',
  description: '内容',
};

function statusPillClass(status: ResearchNode['status']) {
  if (status === 'resolved') return 'bg-[#eef5f2] text-brand border-[#cde0d8]';
  if (status === 'investigating') return 'bg-[#fef3c7] text-[#b45309] border-[#fde68a]';
  return 'bg-canvas text-control border-line';
}

/** 层级展开式卡片树画布：完整呈现长工程议题、状态徽章、结论摘要与证据计数，支持父节点折叠。 */
export function ResearchMapCanvas({
  nodes,
  taskTitle,
  changes,
  selectedId,
  onSelect,
}: {
  nodes: ResearchNode[];
  taskTitle: string;
  changes: Map<string, string[]>;
  selectedId?: string;
  onSelect: (id: string) => void;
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
      const summary = node.conclusion?.trim() || node.criteria?.trim() || '';
      const evidenceCount = node.evidence.filter((item) => item.available).length;

      return (
        <div key={node.id} className="min-w-0">
          <div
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
                className="mt-0.5 grid size-5 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted hover:bg-black/5 hover:text-ink"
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

            <button
              type="button"
              aria-pressed={isSelected}
              aria-label={[node.question, ...types.map((type) => mapChanges[type] ?? type)].join(' · ')}
              onClick={() => onSelect(node.id)}
              className="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left"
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
                            ? 'bg-[#e3f1e8] text-brand'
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

              {(evidenceCount > 0 || !node.required || children.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted">
                  {evidenceCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-brand">
                      <FileText size={11} aria-hidden="true" /> {evidenceCount} 条固定证据
                    </span>
                  )}
                  {children.length > 0 && <span>{children.length} 个子议题</span>}
                  {!node.required && <span>可选探索</span>}
                </div>
              )}
            </button>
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
      className="scrollbar-subtle max-h-[68vh] min-w-0 overflow-auto"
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
            点击上方「自主推进」让助手自动拆解多层研究议题并锚定证据，或点击「+ 新增主题」手动添加首个议题。
          </p>
        </div>
      )}
    </section>
  );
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
          <p className="m-0 whitespace-pre-wrap text-xs text-control [overflow-wrap:anywhere]">
            解决标准 · {focused.criteria}
          </p>
          {focused.reason && (
            <p className="m-0 whitespace-pre-wrap text-xs text-control">{focused.reason}</p>
          )}
          {focused.details && (
            <p className="m-0 whitespace-pre-wrap text-xs text-ink [overflow-wrap:anywhere]">
              {focused.details}
            </p>
          )}
          {focused.evidence.map((item) =>
            renderEvidence ? (
              renderEvidence(item)
            ) : item.url ? (
              <Link key={item.id} to={item.url} target="_blank" rel="noreferrer" className="text-xs">
                {item.title ?? '查看固定证据'}
              </Link>
            ) : (
              <span key={item.id} className="text-xs text-control">
                固定证据暂不可读取
              </span>
            ),
          )}
          {nodeActions?.(earlier, map.nodes.find((node) => node.id === focused.id))}
        </div>
      )}
    </WorkbenchPanel>
  );
}
