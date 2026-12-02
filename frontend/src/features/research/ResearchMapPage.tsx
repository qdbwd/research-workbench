import { Select } from '../../shared/ui/Select';
import { useEffect, useRef, useState } from 'react';
import { GitCompareArrows, Map as MapIcon, Plus } from 'lucide-react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Markdown } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { BackLink, returnLinkState, WorkbenchHeading, WorkbenchPanel } from '../../shared/ui/Workbench';
import { displayResearchTitle, researchApi, researchPath, revisionSuffix, type ResearchTask, type RevisionSummary } from './api';
import { nodeStatuses, type AdoptionPreview, type MapComparison, type ResearchMap, type ResearchNode } from './mapApi';
import { ResearchAdoption } from './ResearchAdoption';
import { ResearchMapCanvas, ResearchMapGraph } from './ResearchCommitMap';
import { ResearchNodeEditor, type ResearchNodeDraft } from './ResearchNodeEditor';

function NodeDetail({ node, version, nodes, onSelect, metadataOnly = false, returnState, taskId }: {
  node?: ResearchNode;
  taskId?: string;
  version?: number;
  nodes: ResearchNode[];
  onSelect?: (id: string) => void;
  metadataOnly?: boolean;
  returnState?: { returnTo?: string; returnLabel?: string };
}) {
  const [excerptOpen, setExcerptOpen] = useState(false);
  if (!node) return <p className="m-0 text-sm text-control">这个版本没有该主题。</p>;
  return <article className="grid min-w-0 gap-4">
    <header>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-control">
        {version != null && <span>V{version}</span>}
        <StatusPill tone={node.status === 'resolved' ? 'success' : node.status === 'investigating' ? 'warning' : 'neutral'}>
          {nodeStatuses[node.status]}
        </StatusPill>
        {!node.required && <span>可选探索</span>}
      </div>
      <h3 className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">{node.question}</h3>
    </header>
    {!metadataOnly && ([
      ['核心结论', node.conclusion], ['解决标准', node.criteria], ['判断理由', node.reason],
    ] as const).filter(([, value]) => Boolean(value)).map(([label, value]) => <section key={label}>
      <h4 className="m-0 text-sm font-semibold">{label}</h4>
      <p className="mt-1 mb-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</p>
    </section>)}
    {!metadataOnly && (node.details || node.evidence.length > 0) && <section className="rounded-xl border border-line bg-canvas p-3.5">
      <Button type="button" className="button-secondary button-compact text-xs" aria-expanded={excerptOpen} onClick={() => setExcerptOpen(!excerptOpen)}>
        {excerptOpen ? '收起原文摘录' : '展开 Markdown 原文摘录'}
      </Button>
      {excerptOpen && node.details && <Markdown text={node.details} />}
      {excerptOpen && node.evidence.length > 0 && <>
      <ul className="mt-2 mb-0 grid gap-2 pl-4 text-sm">
        {node.evidence.map(item => <li key={item.id}>
          {item.url ? <Link to={item.url} state={returnState}>{item.title ?? '打开固定证据'}</Link> : <strong>固定证据无法读取</strong>}
          {item.available && <p className="mt-1 mb-0 text-control [overflow-wrap:anywhere]">
            {item.page ? `第 ${item.page} 页 · ` : ''}
            {item.offset_unit === 'lines' ? `${(item.start ?? 0) + 1}–${item.end} 行` : `${item.start}–${item.end} 字符`}
            {' · '}{item.quote}
          </p>}
        </li>)}
      </ul>
      </>}
    </section>}
    {!metadataOnly && taskId && <>
      <section className="rounded-xl border border-line bg-white p-3.5">
        <h4 className="m-0 mb-2 text-sm font-semibold">关联实验验证</h4>
        {node.linked_experiments?.map((experiment) => <Link key={experiment.id}
          className="button button-secondary mb-1 flex justify-start text-left text-xs"
          to={researchPath(taskId) + '?tab=experiments&attempt=' + encodeURIComponent(experiment.id)}>
          🧪 {experiment.question} · {experiment.status === 'completed' ? '已完成' : experiment.status}
        </Link>)}
        {!node.linked_experiments?.length && <p className="m-0 text-xs text-muted">暂无关联实验。</p>}
      </section>
      <section className="rounded-xl border border-line bg-white p-3.5">
        <h4 className="m-0 mb-2 text-sm font-semibold">关联研发成果</h4>
        {node.linked_deliveries?.map((delivery) => <Link key={delivery.id}
          className="button button-secondary mb-1 flex justify-start text-left text-xs"
          to={researchPath(taskId) + '?tab=deliveries&delivery=' + encodeURIComponent(delivery.id)}>
          {delivery.title} ↗
        </Link>)}
        {!node.linked_deliveries?.length && <p className="m-0 text-xs text-muted">暂无关联成果。</p>}
      </section>
    </>}
    {node.related.length > 0 && <section>
      <h4 className="m-0 text-sm font-semibold">关联主题</h4>
      <ul className="mt-2 mb-0 grid gap-2 pl-4 text-sm">{node.related.map(edge => {
        const target = nodes.find(row => row.id === edge.target_id);
        return <li key={edge.target_id}>
          {onSelect ? <button type="button" className="button button-secondary button-compact" onClick={() => onSelect(edge.target_id)}>
            {target?.question ?? '关联主题'}
          </button> : <strong>{target?.question ?? '关联主题'}</strong>}{' · '}{edge.description}
        </li>;
      })}</ul>
    </section>}
  </article>;
}

function comparisonTree(diff: MapComparison, changedOnly: boolean) {
  const combined = new Map(diff.after.nodes.map(node => [node.id, node]));
  for (const removed of diff.before.nodes) {
    if (!combined.has(removed.id)) combined.set(removed.id, removed);
  }
  const visible = new Set(diff.changes.map(item => item.id));
  if (changedOnly) {
    for (const id of [...visible]) {
      let parent = combined.get(id)?.parent_id;
      while (parent && !visible.has(parent)) {
        visible.add(parent);
        parent = combined.get(parent)?.parent_id;
      }
    }
  }
  return [...combined.values()].filter(node => !changedOnly || visible.has(node.id));
}

function ResearchMapScreen({ taskId, query, setQuery, initialNodeId, onChanged, embedded = false }: {
  taskId: string; query: URLSearchParams; setQuery: (next: Record<string, string>) => void;
  initialNodeId?: string; onChanged?: () => void; embedded?: boolean;
}) {
  const comparing = query.has('before') && query.has('after');
  const workingDiffMode = query.get('diff') === '1';
  const [view, setView] = useState<'tree' | 'graph'>('tree');
  const mapArea = useRef<HTMLDivElement>(null);
  const anchor = query.get('node') ?? initialNodeId;
  const before = query.get('before') ?? '';
  const after = query.get('after') ?? '';
  const fixed = query.get('revision');
  const [refresh, setRefresh] = useState(0);
  const [selectedId, setSelected] = useState(anchor);
  const [edit, setEdit] = useState<{ node: ResearchNode | null; remove?: boolean; inline?: boolean; parentId?: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ResearchNodeDraft>>({});
  const [editorNonce, setEditorNonce] = useState(0);
  const [adoption, setAdoption] = useState<AdoptionPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [statusSaving, setStatusSaving] = useState(false);
  const statusOperation = useRef<{ signature: string; id: string } | null>(null);
  const [error, setError] = useState('');
  const [onlyChanges, setOnlyChanges] = useState(true);
  const base = researchApi(taskId);
  const task = useResource<ResearchTask>(base, refresh);
  const map = useResource<ResearchMap>(comparing ? null : base + '/map' + (
    fixed ? `?revision_id=${encodeURIComponent(fixed)}` : ''
  ), refresh);
  const branch = task.data?.write_branch_id ?? task.data?.main_branch_id;
  const versions = useResource<{ items: RevisionSummary[] }>(
    branch ? base + revisionSuffix(branch) + '?limit=100' : null, refresh,
  );
  const diff = useResource<MapComparison>(comparing
    ? `${base}/map/compare?before=${encodeURIComponent(before)}&after=${encodeURIComponent(after)}`
    : null);
  const working = useResource<{ difference: { map: MapComparison } | null }>(
    branch && workingDiffMode && !fixed && !comparing ? `${base}/branches/${encodeURIComponent(branch)}/working-diff` : null, refresh,
  );
  const workingMap = working.data?.difference?.map;
  const currentNodes = map.data?.nodes ?? [];
  const currentById = new Map(currentNodes.map((node) => [node.id, node]));
  const activeDiff = diff.data ?? (workingDiffMode && workingMap?.after.revision_id === map.data?.revision_id ? workingMap : undefined);
  const differences = new Map(activeDiff?.changes.map(row => [row.id, row.types]));
  for (const node of currentNodes) {
    if (!activeDiff && node.diff_vs_baseline && node.diff_vs_baseline !== 'unchanged') {
      differences.set(node.id, [node.diff_vs_baseline]);
    }
  }
  const nodes = activeDiff
    ? comparisonTree(activeDiff, onlyChanges).map((node) => currentById.get(node.id) ?? node)
    : currentNodes;
  const selected = nodes.find(node => node.id === selectedId) ??
    (activeDiff ? nodes.find(node => differences.has(node.id)) : null) ?? nodes[0];
  const selectedBefore = activeDiff?.before.nodes.find(node => node.id === selected?.id);
  const selectedAfter = activeDiff?.after.nodes.find(node => node.id === selected?.id);
  const adopted = selected ? map.data?.node_adoptions?.[selected.id] : undefined;
  const editable = !fixed && !comparing && !workingDiffMode && task.data?.status === 'open' && task.data.head.id === map.data?.revision_id;
  const removed = selected ? differences.get(selected.id)?.includes('removed') : false;
  const draftKey = branch && selected ? branch + ':' + selected.id : '';
  const draft = drafts[draftKey];
  const inline = editable && !removed && Boolean(edit?.inline && edit.node?.id === selected?.id);
  const isDiff = comparing || workingDiffMode;
  const baselineLabel = map.data?.baseline_commit ? 'C' + map.data.baseline_commit.number : 'V1';

  useEffect(() => {
    setSelected(anchor);
    setEdit(null);
  }, [anchor]);
  useEffect(() => {
    setEdit(null);
  }, [fixed, comparing, workingDiffMode]);
  useEffect(() => {
    if (!anchor || !map.data?.nodes.some((node) => node.id === anchor)) return;
    const target = [...(mapArea.current?.querySelectorAll<HTMLElement>('[data-map-node]') ?? [])]
      .find((item) => item.dataset.mapNode === anchor);
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [anchor, map.data, view]);

  function chooseNode(id: string) {
    setSelected(id);
    setEdit(null);
  }

  function clearDraft() {
    setDrafts((current) => {
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
    setEditorNonce(value => value + 1);
  }

  function chooseVersions(left: string, right: string) {
    setQuery({ before: left, after: right });
    setError('');
  }

  function afterWrite() {
    setRefresh(value => value + 1);
    setEdit(null);
    setAdoption(null);
    onChanged?.();
  }

  async function quickStatus(status: ResearchNode['status']) {
    if (!editable || !selected || !task.data || !map.data || statusSaving || status === selected.status) return;
    const { id, parent_id, required, question, criteria, reason, conclusion, details, evidence_ids, related } = selected;
    const body = {
      expected_control_version: task.data.control_version,
      expected_revision_id: map.data.revision_id,
      operation: { action: 'save', node: {
        id, parent_id, required, question, criteria, reason, conclusion, details, evidence_ids, related, status,
      } },
    };
    const signature = JSON.stringify(body);
    if (statusOperation.current?.signature !== signature) statusOperation.current = { signature, id: crypto.randomUUID() };
    setStatusSaving(true);
    setError('');
    try {
      await send(base + '/map', { ...body, operation_id: statusOperation.current.id });
      statusOperation.current = null;
      afterWrite();
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        statusOperation.current = null;
        setRefresh((value) => value + 1);
        onChanged?.();
      }
    } finally {
      setStatusSaving(false);
    }
  }

  async function preview() {
    if (!task.data || !selectedBefore || previewBusy) return;
    setPreviewBusy(true);
    setError('');
    try {
      setAdoption(await send<AdoptionPreview>(base + '/map/adoption-preview', {
        source_revision_id: before, node_id: selectedBefore.id,
        expected_revision_id: task.data.head.id,
        expected_control_version: task.data.control_version,
      }));
    } catch (failure) {
      setError(messageOf(failure));
      setRefresh(value => value + 1);
    } finally {
      setPreviewBusy(false);
    }
  }

  function versionOptions() {
    return versions.data?.items.map(row => <Select.Option key={row.id} value={row.id}>V{row.number} · {row.reason}</Select.Option>);
  }

  const location = useLocation();
  const returnToMap = returnLinkState(location, '返回研究地图');
  const required = currentNodes.filter((item) => item.required);
  const resolvedCount = required.filter((item) => item.status === 'resolved').length;
  const workbench = task.data?.workbench;
  const latest = workbench?.latest_delivery;
  const git = workbench?.git;
  const chat = task.data?.home_conversation_id;
  const shortTitle = task.data ? displayResearchTitle(task.data.title, 36) : '研发工作台';

  return <div className={embedded ? 'min-w-0' : 'mx-auto max-w-6xl'}>
    {!embedded && <BackLink to={researchPath(taskId)}>返回研发任务</BackLink>}
    {!embedded && <WorkbenchHeading title="研究地图" eyebrow={shortTitle} />}
    <header className="mb-3 grid gap-3 rounded-xl border border-line bg-white p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-full border border-line bg-canvas px-2.5 py-1 font-mono text-control">
            {git?.branch_name ?? task.data?.write_branch_name ?? 'main'} · {baselineLabel}
            {!!git?.uncommitted_total && ' + ' + git.uncommitted_total + ' 处未提交变更'}
          </span>
          <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-1 text-brand">
            必答议题 {resolvedCount}/{required.length} 已解决
          </span>
          {fixed && <span className="text-muted">冻结研究地图快照 · V{map.data?.number} · 只读</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex gap-0.5 rounded-lg border border-line bg-canvas p-0.5" role="group" aria-label="地图视图">
            <Button type="button" className={view === 'tree' ? 'button-compact' : 'button-secondary button-compact'} aria-pressed={view === 'tree'} onClick={() => setView('tree')}>列表树</Button>
            <Button type="button" className={view === 'graph' ? 'button-compact' : 'button-secondary button-compact'} aria-pressed={view === 'graph'} onClick={() => setView('graph')}>导图视图</Button>
          </div>
          {!isDiff && !fixed && <Button type="button" className="button-secondary text-xs text-brand" onClick={() => setQuery({ diff: '1' })}>
            <GitCompareArrows size={14} aria-hidden="true" /> 查看变更 Diff（vs {baselineLabel}）
          </Button>}
          {fixed && <>
            {branch && versions.data?.items.some(({ id }) => id === fixed) &&
              <Link className="button button-secondary text-xs" to={researchPath(taskId) + revisionSuffix(branch) + '/' + encodeURIComponent(fixed)}>
                查看固定简报
              </Link>}
            <Button type="button" className="button-secondary text-xs" onClick={() => setQuery({})}>返回当前工作区</Button>
          </>}
          {editable && <Button type="button" className="text-xs" onClick={() => setEdit({ node: null })}>
            <Plus size={14} aria-hidden="true" /> 新增主题
          </Button>}
        </div>
      </div>
      {!isDiff && <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">自动保存历史</span>
        <Select aria-label="自动保存历史" value={fixed ?? ''} onValueChange={(revision) => setQuery(revision ? { revision } : {})}>
          <Select.Option value="">当前工作区进展（最新）</Select.Option>
          {fixed && !versions.data?.items.some(({ id }) => id === fixed) &&
            <Select.Option value={fixed}>固定修订 V{map.data?.number ?? '—'}</Select.Option>}
          {versionOptions()}
        </Select>
        {!fixed && !!versions.data?.items.length && <Button type="button" className="button-secondary button-compact text-xs" onClick={() => {
          const available = versions.data?.items;
          if (available?.length) chooseVersions(available[1]?.id ?? available[0].id, available[0].id);
        }}>版本对比</Button>}
      </div>}
    </header>
    {latest && !fixed && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-3 text-xs text-brand">
      <span><strong>当前成果锚点</strong> · {latest.title}</span>
      <Link className="button button-compact text-xs" to={researchPath(taskId) + '?tab=deliveries&delivery=' + encodeURIComponent(latest.id)}>
        {latest.status === 'submitted' ? '查看并验收成果 ↗' : '查看研发成果 ↗'}
      </Link>
    </div>}
    {isDiff && <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-3 text-xs text-brand">
      <strong>Git Diff 模式</strong>
      {workingDiffMode && <span>{baselineLabel} → HEAD · {activeDiff?.changes.length ?? 0} 处议题变更</span>}
      {workingDiffMode && <label className="m-0 flex flex-row items-center gap-1.5"><input type="checkbox" checked={onlyChanges}
        onChange={(event) => setOnlyChanges(event.target.checked)} /> 只看差异</label>}
      <Button type="button" className="button-secondary button-compact ml-auto text-xs" onClick={() => setQuery({})}>退出 Diff</Button>
    </div>}
    {comparing && <div className="mb-5 grid items-end gap-3 rounded-xl border border-line bg-white p-4 sm:grid-cols-[1fr_1fr_auto]">
      <label className="grid min-w-0 gap-1.5 text-sm font-semibold">起始版本
        <Select value={before} onValueChange={(nextValue) => chooseVersions(nextValue, after)}>{versionOptions()}</Select>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-semibold">对照版本
        <Select value={after} onValueChange={(nextValue) => chooseVersions(before, nextValue)}>{versionOptions()}</Select>
      </label>
      <label className="flex items-center gap-2 py-2 text-sm"><input type="checkbox" checked={onlyChanges}
        onChange={event => setOnlyChanges(event.target.checked)} /> 只看差异</label>
    </div>}
    <ErrorBox message={error || task.error || map.error || diff.error || versions.error || working.error} />
    {view === 'graph' && task.data && !map.loading && !diff.loading && <div ref={mapArea} className="mb-4 min-w-0">
      <ResearchMapGraph nodes={nodes} taskTitle={task.data.title} changes={differences}
        selectedId={selected?.id} onSelect={chooseNode} />
    </div>}
    <div className={selected && view === 'tree' ? 'grid items-start gap-5 lg:grid-cols-[340px_minmax(0,1fr)]' : 'grid items-start gap-5'}>
      {(view === 'tree' || map.loading || diff.loading) && <WorkbenchPanel title={isDiff ? '主题差异' : '研究主题'}
        description={map.data ? '版本 ' + map.data.number : undefined}>
        <div ref={mapArea}>
          {task.data && !map.loading && !diff.loading && <ResearchMapCanvas nodes={nodes} taskTitle={shortTitle}
            changes={differences} selectedId={selected?.id} onSelect={chooseNode} />}
        </div>
        {(map.loading || diff.loading) && <p className="flex items-center gap-2 text-sm text-control">
          <MapIcon size={16} aria-hidden="true" />
          正在读取地图…
        </p>}
        {!map.loading && !diff.loading && isDiff && !nodes.length && <p className="mt-2 flex items-center gap-2 text-sm text-control">
          <MapIcon size={16} aria-hidden="true" />
          所选版本没有地图差异。
        </p>}
      </WorkbenchPanel>}
      {selected && <WorkbenchPanel title={isDiff ? '版本详情' : '主题详情'}>
        {isDiff && activeDiff ? <>
          {selectedBefore && selectedAfter && selectedBefore.parent_id !== selectedAfter.parent_id && <p className="mb-4 text-sm text-control">
            {activeDiff.before.nodes.find(node => node.id === selectedBefore.parent_id)?.question ?? '顶层主题'}
            {' → '}
            {activeDiff.after.nodes.find(node => node.id === selectedAfter.parent_id)?.question ?? '顶层主题'}
          </p>}
          <div className="grid gap-4 md:grid-cols-2">
            <div className="min-w-0 rounded-xl border border-line p-4"><NodeDetail node={selectedBefore}
              version={activeDiff.before.number} nodes={activeDiff.before.nodes} returnState={returnToMap} /></div>
            <div className="min-w-0 rounded-xl border border-line p-4"><NodeDetail node={selectedAfter}
              version={activeDiff.after.number} nodes={activeDiff.after.nodes} returnState={returnToMap} /></div>
          </div>
          {comparing && task.data?.status === 'open' && selectedBefore?.conclusion && before !== task.data.head.id &&
            <Button type="button" className="button-secondary mt-4" disabled={previewBusy} onClick={() => void preview()}>预览采纳历史结论</Button>}
        </> : <>
          {removed && <p className="mb-2 text-xs font-medium text-danger">已删除 · 历史详情</p>}
          <div className="sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-white p-2">
            {editable && !inline && <>
              <Select aria-label="快捷修改主题状态" value={selected.status} disabled={statusSaving || map.loading || task.loading}
                onValueChange={(status) => void quickStatus(status as ResearchNode['status'])}>
                {Object.entries(nodeStatuses).map(([value, label]) => <Select.Option key={value} value={value}>{label}</Select.Option>)}
              </Select>
              <Button type="button" className="button-secondary button-compact text-xs text-brand"
                onClick={() => setEdit({ node: selected, inline: true })}>编辑主题</Button>
            </>}
            {chat && <Link className="button button-secondary button-compact text-xs"
              to={'/chat/' + encodeURIComponent(chat) + '?followup_node=' + encodeURIComponent(selected.id) + (fixed ? '&followup_revision=' + encodeURIComponent(fixed) : '')}>
              在聊天中追问
            </Link>}
            {editable && !inline && <>
              <Button type="button" className="button-secondary button-compact text-xs" onClick={() => setEdit({ node: null, parentId: selected.id })}>添加子主题</Button>
              <Button type="button" className="button-secondary button-compact text-xs text-danger" onClick={() => setEdit({ node: selected, remove: true })}>移除</Button>
            </>}
          </div>
          <NodeDetail key={selected.id} node={selected} taskId={taskId} nodes={nodes} onSelect={chooseNode}
            metadataOnly={inline} returnState={returnToMap} />
          {adopted && <p className="mt-2 mb-0 text-xs text-control">
            来源提交 {adopted.research_commit_id.slice(0, 8)} · <Link target="_blank" rel="noreferrer"
              to={researchPath(taskId) + '/map?' + new URLSearchParams({ revision: adopted.research_revision_id, node: adopted.node_id })}>
              查看固定来源地图
            </Link>
          </p>}
          {inline && task.data && map.data && <div className="mt-4 grid gap-4 border-t border-line pt-4">
            <ResearchNodeEditor key={`${draftKey}:${draft?.binding.revision ?? map.data.revision_id}:${editorNonce}`}
              task={task.data} map={map.data} node={selected} inline draft={draft}
              onDraft={value => setDrafts(current => ({ ...current, [draftKey]: value }))}
              onSaved={() => { clearDraft(); afterWrite(); }} onClose={() => { clearDraft(); setEdit(null); }}
              onConflict={() => setRefresh(value => value + 1)} />
          </div>}
        </>}
      </WorkbenchPanel>}
    </div>
    {edit && !edit.inline && task.data && map.data && <ResearchNodeEditor task={task.data} map={map.data} node={edit.node}
      parentId={edit.parentId} remove={edit.remove} onSaved={(next) => {
        if (edit.remove) clearDraft();
        else if (!edit.node) setSelected(next?.nodes.find((node) => !currentById.has(node.id))?.id);
        afterWrite();
      }}
      onClose={() => setEdit(null)} onConflict={() => setRefresh(value => value + 1)} />}
    {adoption && task.data && <ResearchAdoption task={task.data} preview={adoption}
      onClose={() => setAdoption(null)} onSaved={afterWrite} />}
    {comparing && task.data && after !== task.data.head.id && <p className="mt-4 text-sm text-control">
      对照保留当前所选版本。{' '}
      {embedded ? <button type="button" className="button button-secondary button-compact" onClick={() => chooseVersions(before, task.data!.head.id)}>将右侧切换到最新进展</button>
        : <Link to={`?before=${encodeURIComponent(before)}&after=${encodeURIComponent(task.data.head.id)}`}>将右侧切换到最新进展</Link>}
    </p>}
  </div>;
}

export function ResearchMapPage() {
  const { taskId } = useParams();
  const [query, setQuery] = useSearchParams();
  return taskId ? <ResearchMapScreen key={taskId} taskId={taskId} query={query} setQuery={setQuery} /> : null;
}

/** 会话内浏览地图使用局部参数，避免改变会话锚点或丢失草稿。 */
export function EmbeddedResearchMap({ taskId, initialNodeId, workbenchQuery, onWorkbenchQuery, onChanged }: {
  taskId: string;
  initialNodeId?: string;
  workbenchQuery?: URLSearchParams;
  onWorkbenchQuery?: (next: Record<string, string>) => void;
  onChanged?: () => void;
}) {
  const [query, setQuery] = useState<Record<string, string>>({});
  const effective = workbenchQuery ?? new URLSearchParams(query);
  return <ResearchMapScreen key={taskId} taskId={taskId}
    query={effective} setQuery={onWorkbenchQuery ?? setQuery} initialNodeId={initialNodeId} onChanged={onChanged} embedded />;
}
