import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { DetailDialog } from '../../shared/ui/Workbench';
import { briefFields } from './ResearchBrief';
import { ResearchCommitMap } from './ResearchCommitMap';
import { researchPhases, type BranchConversation, type HistoryConversation, type ResearchRevision } from './api';
import { nodeStatuses, type CommitAdoptionSource, type MapComparison, type ResearchMap, type ResearchNode } from './mapApi';

export type ResearchBranch = {
  id: string; name: string; head: ResearchRevision; latest_commit_id: string | null;
  fork_commit_id: string | null; archived_at: string | null;
  fork_source?: { branch_name: string; commit_id: string; short_hash: string } | null;
  commits?: ResearchCommitEntry[];
  active_conversation?: BranchConversation | null;
  history_conversations?: HistoryConversation[];
  conversation?: BranchConversation | null;
};
export type ResearchCommitEntry = {
  id: string; branch_id: string; number: number; message: string; created_at: string;
  short_hash: string; parent_commit_id?: string | null;
  accepted_delivery_ids?: string[]; accepted_deliveries?: { id: string; title: string }[];
};
export type Snapshot = {
  revision: ResearchRevision;
  map: ResearchMap;
  material_refs: { source_id: string; source_version_id: string; title: string }[];
  knowledge_refs: { knowledge_version_id: string; title: string; version: number }[];
  experiments: { id: string; status: string; specification: { question: string; script?: string | null }; receipt?: unknown }[];
  deliveries: { id: string; status: string; content: { title: string; diagnosis: string; recommendations: string; limitations?: string } }[];
};
export type ResearchCommit = ResearchCommitEntry & { snapshot: Snapshot };
type AssetKind = 'material_refs' | 'knowledge_refs' | 'experiments' | 'deliveries';
type Asset = Snapshot[AssetKind][number];
type AssetChange = { kind: AssetKind; id: string; before: Asset | null; after: Asset | null };
type BriefChange = { field: string; label: string; before: unknown; after: unknown };
export type Difference = {
  map: MapComparison; brief_diff: BriefChange[]; assets: AssetChange[];
};
export type ComparisonRef = { id: string; commit_id: string | null; snapshot: Snapshot };

const assetLabels: Record<AssetKind, string> = {
  material_refs: '资料', knowledge_refs: '知识版本', experiments: '实验', deliveries: '成果',
};
const statusNames: Record<string, string> = {
  awaiting_approval: '待批准', approved: '已批准', dispatched: '已派发', running: '运行中',
  cancel_requested: '待取消', completed: '已完成', cancelled: '已取消', failed: '失败',
  timed_out: '超时', unknown: '待核对', stale: '已过时', finalizing: '收尾中', blocked: '已阻塞',
  submitted: '待验收', accepted: '已验收', changes_requested: '待修改', superseded: '已替换',
};
export const dimensions = ['① 研发简报与阶段', '② 研究地图议题', '③ 实验验证与回执', '④ 资料与交付成果'] as const;
export const snapshotHash = (commit: ResearchCommitEntry) => `#${commit.short_hash ?? commit.id.slice(0, 7)}`;

function phaseLabel(value: unknown) {
  return typeof value === 'string' && value in researchPhases ? researchPhases[value as keyof typeof researchPhases] : value;
}

function briefValue(field: string, value: unknown): string {
  if (field === 'phase') return String(phaseLabel(value) ?? '');
  if (field === 'phase_pinned') return value ? '手动锁定' : '自动推进';
  if (Array.isArray(value)) return value.join('、');
  return value == null ? '' : String(value);
}

function snapshotFields(state: ResearchRevision['state']) {
  return [
    ...briefFields.map(({ name, label }) => ({ field: name, label, value: state.brief[name] })),
    { field: 'phase', label: '研发阶段', value: state.phase },
    { field: 'phase_pinned', label: '阶段模式', value: state.phase_pinned ?? false },
    { field: 'custom_instructions', label: '补充指令', value: state.custom_instructions ?? '' },
    ...(state.skill_names?.length ? [{ field: 'skill_names', label: '历史聚焦技能', value: state.skill_names }] : []),
  ];
}

export function Dimensions({ values, changed = [] }: { values: string[]; changed?: boolean[] }) {
  return <div className="grid grid-cols-2 gap-2 min-[721px]:grid-cols-4">
    {dimensions.map((name, index) => <div key={name} className={`min-w-0 rounded-[10px] border px-[11px] py-[9px] ${changed[index]
      ? 'border-[#cde0d8] bg-[#eef5f2]' : 'border-line bg-canvas'}`}>
      <div className="text-[11.5px] text-muted">{name}</div>
      <div className={`mt-0.5 text-[13.5px] font-semibold ${changed[index] ? 'text-brand' : 'text-ink'}`}>{values[index]}</div>
    </div>)}
  </div>;
}

function assetIdentity(item: Asset) {
  return 'source_version_id' in item ? item.source_version_id : 'knowledge_version_id' in item ? item.knowledge_version_id : item.id;
}

function assetTitle(item: Asset) {
  return 'title' in item ? item.title : 'specification' in item ? item.specification.question : item.content.title;
}

function AssetDetails({ item, preview = false, accepted = false }: { item: Asset; preview?: boolean; accepted?: boolean }) {
  const title = assetTitle(item);
  if ('source_id' in item) return preview ? <>{title}</> :
    <Link to={`/sources/${encodeURIComponent(item.source_id)}?version=${encodeURIComponent(item.source_version_id)}`} target="_blank" rel="noreferrer">{title}</Link>;
  if ('knowledge_version_id' in item) return <>{title} · V{item.version}</>;
  const status = accepted ? '已验收' : statusNames[item.status] ?? item.status;
  const label = `${title} · ${status}`;
  if (preview) return <>{label}</>;
  return <DetailDialog title={label}>
    {'specification' in item ? <>
      {item.specification.script && <section><h3 className="text-sm font-semibold">固定实验脚本</h3>
        <pre className="max-h-64 overflow-auto text-xs">{item.specification.script}</pre></section>}
      {item.receipt != null && <section><h3 className="text-sm font-semibold">实验回执</h3>
        <pre className="max-h-64 overflow-auto text-xs">{JSON.stringify(item.receipt, null, 2)}</pre></section>}
      {!item.specification.script && item.receipt == null && <p className="m-0 text-control">暂无脚本和实验回执。</p>}
    </> : <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
      {[item.content.diagnosis, item.content.recommendations, item.content.limitations].filter(Boolean).join('\n\n')}
    </div>}
  </DetailDialog>;
}

export function SnapshotContent({ snapshot, taskTitle, preview = false, acceptedIds = [], onAdopt }: {
  snapshot: Snapshot; taskTitle: string; preview?: boolean; acceptedIds?: string[]; onAdopt?: (node: ResearchNode) => void;
}) {
  const state = snapshot.revision.state;
  const required = snapshot.map.nodes.filter((node) => node.required);
  const accepted = new Set([...acceptedIds, ...snapshot.deliveries.filter((item) => item.status === 'accepted').map((item) => item.id)]);
  return <div className="grid gap-2.5">
    <Dimensions values={[
      `${researchPhases[state.phase]} · ${briefFields.filter(({ name }) => Boolean(state.brief[name])).length}/${briefFields.length} 已填`,
      `${required.filter((node) => node.status === 'resolved').length}/${required.length} 必答已解决`,
      `${snapshot.experiments.filter((item) => item.status === 'completed').length} 项完成 · ${snapshot.experiments.filter((item) => item.status === 'awaiting_approval').length} 待审`,
      `${snapshot.material_refs.length} 份资料 · ${accepted.size} 已验收`,
    ]} />
    <section className="grid gap-1.5 rounded-[10px] border border-line bg-canvas px-3 py-2.5 text-[12.5px]">
      <h3 className="m-0 font-semibold text-brand">{dimensions[0]}快照</h3>
      <dl className="m-0 grid gap-1">
        {snapshotFields(state).filter(({ field, value }) => briefValue(field, value) !== '').map(({ field, label, value }) =>
          <div key={field} className="flex flex-wrap items-baseline gap-x-2">
            <dt className="font-semibold">{label}</dt><dd className="m-0 min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{briefValue(field, value)}</dd>
          </div>)}
      </dl>
    </section>
    <div className="rounded-[10px] border border-line bg-canvas px-3 py-2.5">
      <h3 className="mb-2 mt-0 text-[12.5px] font-semibold text-brand">{dimensions[1]}（{snapshot.map.nodes.length} 项）</h3>
      <ResearchCommitMap map={snapshot.map} taskTitle={taskTitle} nodeActions={onAdopt ? (_, node) => node &&
        <Button type="button" variant="secondary" compact onClick={() => onAdopt(node)}>从此快照采纳节点</Button> : undefined} />
    </div>
    <div className="grid gap-2.5 md:grid-cols-2">
      {([['experiments'], ['material_refs', 'knowledge_refs', 'deliveries']] as AssetKind[][]).map((kinds, index) =>
        <section key={kinds[0]} className="grid content-start gap-2 rounded-[10px] border border-line bg-canvas px-3 py-2.5 text-[12.5px]">
          <h3 className="m-0 font-semibold text-brand">{dimensions[index + 2]}</h3>
          {kinds.map((kind) => snapshot[kind].length ? <ul key={kind} aria-label={`固定${assetLabels[kind]}`} className="m-0 grid gap-1 pl-4">
            {snapshot[kind].map((item) => <li key={assetIdentity(item)} className="min-w-0 [overflow-wrap:anywhere]">
              <AssetDetails item={item} preview={preview} accepted={'content' in item && accepted.has(item.id)} />
            </li>)}
          </ul> : null)}
          {!kinds.some((kind) => snapshot[kind].length) && <p className="m-0 text-muted">暂无记录。</p>}
        </section>)}
    </div>
  </div>;
}

export function differenceCounts(difference?: Difference | null) {
  const rows = difference?.assets ?? [];
  return [difference?.brief_diff?.length ?? 0, difference?.map.changes.length ?? 0,
    rows.filter(({ kind }) => kind === 'experiments').length, rows.filter(({ kind }) => kind !== 'experiments').length];
}

type SplitRow = { key: string; title: string; changed: boolean; before: ReactNode; after: ReactNode; actions?: ReactNode };
type DiffGroup = { title: string; rows: SplitRow[] };

function NodeValues({ node, nodes }: { node: ResearchNode; nodes: ResearchNode[] }) {
  return <div className="grid gap-1.5">
    <div className="flex items-start justify-between gap-2"><strong>{node.question}</strong>
      <StatusPill tone={node.status === 'resolved' ? 'success' : 'neutral'}>{nodeStatuses[node.status]}</StatusPill></div>
    <p className="m-0">{nodes.find((parent) => parent.id === node.parent_id)?.question ?? '顶层主题'} · {node.required ? '必答' : '可选'}</p>
    {node.conclusion && <p className="m-0 whitespace-pre-wrap">{node.conclusion}</p>}
    {node.criteria && <p className="m-0 whitespace-pre-wrap text-control">解决标准 · {node.criteria}</p>}
    {node.ruled_out && <p className="m-0 whitespace-pre-wrap rounded-lg border border-[#eed7ab] bg-[#fef8ec] p-2 text-[#80551d]">
      已排除方向 / 踩坑记录 · {node.ruled_out}
    </p>}
    {node.reason && <p className="m-0 whitespace-pre-wrap text-control">判断理由 · {node.reason}</p>}
    {node.details && <p className="m-0 whitespace-pre-wrap text-control">{node.details}</p>}
    {node.related.map((edge) => <p key={edge.target_id} className="m-0 text-control">
      关联 · {nodes.find((related) => related.id === edge.target_id)?.question ?? '固定议题'} · {edge.description}</p>)}
    {node.evidence
      .filter((entry) => entry.available && Boolean(entry.url))
      .map((entry) => (
        <Link key={entry.id} to={entry.url!} target="_blank" rel="noreferrer">{entry.title ?? '查看摘录'}</Link>
      ))}
  </div>;
}

export function buildDiffGroups(difference: Difference, left?: ComparisonRef, right?: ComparisonRef,
  onAdopt?: (source: CommitAdoptionSource) => void): DiffGroup[] {
  const { map, assets } = difference;
  const fields = new Map((difference.brief_diff ?? []).map((change) => [change.field, change]));
  if (left && right) {
    const rightFields = new Map(snapshotFields(right.snapshot.revision.state).map(({ field, value }) => [field, value]));
    for (const { field, label, value } of snapshotFields(left.snapshot.revision.state)) {
      if (!fields.has(field)) fields.set(field, { field, label, before: value, after: rightFields.get(field) });
    }
  }
  const changedFields = new Set((difference.brief_diff ?? []).map(({ field }) => field));
  const brief = [...fields.values()].map(({ field, label, before, after }) => ({ key: field, title: label,
    changed: changedFields.has(field), before: briefValue(field, before), after: briefValue(field, after) }));

  const changedNodes = new Set(map.changes.map(({ id }) => id));
  const beforeNodes = new Map(map.before.nodes.map((node) => [node.id, node]));
  const afterNodes = new Map(map.after.nodes.map((node) => [node.id, node]));
  const nodeIds = left && right ? [...new Set([...afterNodes.keys(), ...beforeNodes.keys()])] : [...changedNodes];
  const nodes = nodeIds.map((id) => {
    const before = beforeNodes.get(id);
    const after = afterNodes.get(id);
    const changed = changedNodes.has(id);
    const beforeCommitId = before && left?.commit_id;
    const afterCommitId = after && right?.commit_id;
    return { key: id, title: '议题：' + (after?.question ?? before?.question ?? ''), changed,
      before: before && <NodeValues node={before} nodes={map.before.nodes} />,
      after: after && <NodeValues node={after} nodes={map.after.nodes} />,
      actions: changed && onAdopt && (beforeCommitId || afterCommitId) ? <>
        {before && beforeCommitId && <Button type="button" variant="secondary" compact onClick={() =>
          onAdopt({ node: before, commitId: beforeCommitId, revisionId: map.before.revision_id })}>← 采纳左侧</Button>}
        {after && afterCommitId && <Button type="button" variant="secondary" compact onClick={() =>
          onAdopt({ node: after, commitId: afterCommitId, revisionId: map.after.revision_id })}>采纳右侧 →</Button>}
      </> : undefined,
    };
  });
  const assetRows = (Object.keys(assetLabels) as AssetKind[]).flatMap((kind) => {
    const changes = new Map(assets.filter((item) => item.kind === kind).map((item) => [item.id, item]));
    const beforeAssets = new Map(left?.snapshot[kind].map((item) => [assetIdentity(item), item]));
    const afterAssets = new Map(right?.snapshot[kind].map((item) => [assetIdentity(item), item]));
    const keys = new Set([...changes.keys(), ...beforeAssets.keys(), ...afterAssets.keys()]);
    return [...keys].map((id) => {
      const before = beforeAssets.get(id) ?? changes.get(id)?.before;
      const after = afterAssets.get(id) ?? changes.get(id)?.after;
      const item = after ?? before;
      return { key: kind + id, kind, title: item ? `${assetLabels[kind]} · ${assetTitle(item)}` : assetLabels[kind], changed: changes.has(id),
        before: before && <AssetDetails item={before} />, after: after && <AssetDetails item={after} /> };
    });
  });
  return [brief, nodes, assetRows.filter(({ kind }) => kind === 'experiments'), assetRows.filter(({ kind }) => kind !== 'experiments')]
    .map((rows, index) => ({ title: dimensions[index], rows }));
}

export function SplitDiff({ groups, onlyChanges, leftLabel = '左侧基线', rightLabel = '右侧对照' }: {
  groups: DiffGroup[]; onlyChanges: boolean; leftLabel?: string; rightLabel?: string;
}) {
  const visible = groups.map(({ title, rows }) => ({ title, rows: onlyChanges ? rows.filter(({ changed }) => changed) : rows }));
  if (visible.every(({ rows }) => rows.length === 0)) return <p className="m-0 rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-muted">没有差异。</p>;
  return <div className="grid gap-3">
    {visible.filter(({ rows }) => rows.length).map(({ title, rows }) => <section key={title} aria-label={title} className="min-w-0 overflow-hidden rounded-xl border border-line bg-white">
      <h3 className="m-0 border-b border-line bg-canvas px-3.5 py-2 text-[12.5px] font-semibold text-brand">{title}</h3>
      {rows.map(({ key, title: rowTitle, changed, before, after, actions }) => <div key={key} className="border-line [&+&]:border-t">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-3.5 py-[9px] text-[12.5px] font-semibold">
          <span className="min-w-0 [overflow-wrap:anywhere]">{rowTitle}</span>
          {!changed ? <StatusPill>无差异</StatusPill> : actions && <div className="flex flex-wrap gap-1.5">{actions}</div>}
        </div>
        <div className="grid md:grid-cols-2">
          {[{ label: leftLabel, value: before, tone: 'border-[#fecaca] bg-[#fef2f2]' },
            { label: rightLabel, value: after, tone: 'border-[#a7f3d0] bg-[#ecfdf5]' }].map(({ label, value, tone }, index) =>
              <div key={index} className={`min-w-0 px-3.5 py-3 text-[12.5px] ${index ? 'border-t border-line md:border-l md:border-t-0' : ''}`}>
                <div className="mb-1 text-[11px] font-semibold text-muted">{label}</div>
                <div className={`whitespace-pre-wrap rounded-lg border px-2.5 py-2 [overflow-wrap:anywhere] ${changed && value
                  ? tone : 'border-line bg-canvas text-control'}`}>{value || '此版本无内容'}</div>
              </div>)}
        </div>
      </div>)}
    </section>)}
  </div>;
}
