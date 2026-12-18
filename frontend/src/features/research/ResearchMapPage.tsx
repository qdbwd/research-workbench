import { isCompanionWindow } from '../../shared/companion/bridge';
import { useWorkspace } from '../../shared/state/workspace';
import { experimentLink, labels, useExperimentUpdates, useExperimentStream, type Series, type Attempts } from './experimentApi';
import { SeriesSummary } from './ResearchExperimentsPage';
import { PreviewSplit, usePreviewTabs } from '../chat/preview/usePreviewTabs';
import { Select } from '../../shared/ui/Select';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FlaskConical, GitBranch, Map as MapIcon, Plus } from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Markdown, ObjectLink } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { BackLink, WorkbenchHeading, WorkbenchPanel } from '../../shared/ui/Workbench';
import { bindResearchConversation, displayResearchTitle, researchApi, researchPath, resolveBranchConversation, revisionSuffix, type BranchConversationList, type ResearchTask } from './api';
import { visibleNodeExcerpts, nodeStatuses, type ResearchMap, type ResearchNode } from './mapApi';
import { ResearchMapCanvas, ResearchMapGraph } from './ResearchCommitMap';
import { ResearchNodeEditor, type ResearchNodeDraft } from './ResearchNodeEditor';

function NodeDetail({ node, series, seriesLoading, seriesError, onRetrySeries, version, nodes, onSelect, metadataOnly = false, preview, taskId, branchParam }: {
  node?: ResearchNode; series?:Series[];
  seriesLoading: boolean; seriesError: string; onRetrySeries: () => void;
  taskId?: string;
  branchParam?: string;
  version?: number;
  nodes: ResearchNode[];
  onSelect?: (id: string) => void;
  metadataOnly?: boolean;
  preview: ReturnType<typeof usePreviewTabs>;
}) {
  const excerpts = node ? visibleNodeExcerpts(node) : [];
  const links = { onOpenFile: preview.openFile };
  const branchSuffix = branchParam ? `&branch=${encodeURIComponent(branchParam)}` : '';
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
      <Markdown text={value} {...links} />
    </section>)}
    {!metadataOnly && node.ruled_out && <section className="rounded-xl border border-[#eed7ab] bg-[#fef8ec] p-3 text-[#80551d]">
      <h4 className="m-0 text-xs font-semibold">已排除方向 / 踩坑记录</h4>
      <Markdown text={node.ruled_out} {...links} />
    </section>}
    {!metadataOnly && node.details && <section aria-label="补充说明" className="rounded-xl border border-line bg-canvas p-3.5">
      <h4 className="m-0 mb-2 text-[13px] font-semibold">补充说明</h4>
      <Markdown text={node.details} {...links} />
    </section>}
    {!metadataOnly && excerpts.length > 0 && <section className="grid gap-2 rounded-xl border border-line bg-canvas p-3.5">
      <h4 className="m-0 text-[13px] font-semibold">附带摘录与回执</h4>
      {excerpts.map(item => <div key={item.id} className="rounded-lg border border-line bg-white px-2.5 py-2 text-[13px]">
        <ObjectLink href={item.url!} onOpenFile={preview.openFile}>
          {item.title ?? '摘录与回执'}</ObjectLink>
      </div>)}
    </section>}
    {!metadataOnly && taskId && <>
      <section className="rounded-xl border border-line bg-white p-3.5">
        <h4 className="m-0 mb-2 text-sm font-semibold">关联实验验证</h4>
        {seriesError&&<div className="mb-2">
          <ErrorBox message={'关联实验加载失败：'+seriesError}/>
          <Button compact variant="secondary" onClick={onRetrySeries}>重试加载关联实验</Button>
        </div>}
        {seriesLoading&&!series&&<p role="status" className="m-0 text-xs text-muted">正在读取关联实验…</p>}
        <div className="grid max-h-64 gap-2 overflow-auto">{series?.map(item=>
          <Link key={item.id} className="grid min-w-0 gap-1 rounded-xl border border-line p-3 hover:border-brand"
            to={experimentLink(taskId,item.branch_id,item.target_node_id,item.id)}><SeriesSummary series={item}/></Link>)}</div>
        {node.linked_experiments?.map((experiment) => <Link key={experiment.id}
          className="button button-secondary mb-1 flex justify-start text-left text-xs"
          to={researchPath(taskId) + '?tab=experiments&attempt=' + encodeURIComponent(experiment.id) + branchSuffix}>
          <FlaskConical size={13} className="shrink-0" aria-hidden="true" /> {experiment.question} · {labels[experiment.status] ?? '待核对'}
        </Link>)}
        {!seriesLoading && !seriesError && !series?.length && !node.linked_experiments?.length && <p className="m-0 text-xs text-muted">暂无关联实验。</p>}
      </section>
      <section className="rounded-xl border border-line bg-white p-3.5">
        <h4 className="m-0 mb-2 text-sm font-semibold">关联研发成果</h4>
        {node.linked_deliveries?.map((delivery) => <Link key={delivery.id}
          className="button button-secondary mb-1 flex justify-start text-left text-xs"
          to={researchPath(taskId) + '?tab=deliveries&delivery=' + encodeURIComponent(delivery.id) + branchSuffix}>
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

function ResearchMapScreen({ taskId, branchId, activeConversationId, activeConversationBlocked, query, setQuery, initialNodeId, onChanged, onShowVersions, embedded = false }: {
  taskId: string; branchId?: string; activeConversationId?: string | null; activeConversationBlocked?: string;
  query: URLSearchParams; setQuery: (next: Record<string, string>) => void;
  initialNodeId?: string; onChanged?: () => void; onShowVersions?: () => void; embedded?: boolean;
}) {
  const [view, setView] = useState<'tree' | 'graph'>('tree');
  const mapArea = useRef<HTMLDivElement>(null);
  const anchor = query.get('node') ?? initialNodeId;
  const fixed = query.get('revision');
  const effectiveBranch = branchId ?? query.get('branch') ?? undefined;
  const [revision, setRefresh] = useState(0);
  const workspaceVersion = useWorkspace().version;
  const refresh = revision + (isCompanionWindow() ? workspaceVersion : 0);
  const [selectedId, setSelected] = useState(anchor);
  const [edit, setEdit] = useState<{ node: ResearchNode | null; remove?: boolean; inline?: boolean; parentId?: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ResearchNodeDraft>>({});
  const [editorNonce, setEditorNonce] = useState(0);
  const [statusSaving, setStatusSaving] = useState(false);
  const statusOperation = useRef<{ signature: string; id: string } | null>(null);
  const [error, setError] = useState('');
  const base = researchApi(taskId);
  const taskUrl = effectiveBranch ? `${base}?branch_id=${encodeURIComponent(effectiveBranch)}` : base;
  const mapQuery = new URLSearchParams();
  if (fixed) mapQuery.set('revision_id', fixed);
  else if (effectiveBranch) mapQuery.set('branch_id', effectiveBranch);
  const mapQueryStr = mapQuery.toString();
  const task = useResource<ResearchTask>(taskUrl, refresh);
  const map = useResource<ResearchMap>(base + '/map' + (mapQueryStr ? `?${mapQueryStr}` : ''), refresh);
  const branch = effectiveBranch ?? task.data?.viewed_branch_id ?? task.data?.head.branch_id ?? task.data?.write_branch_id ?? task.data?.main_branch_id;
  const writingBranchId = task.data?.write_branch_id ?? task.data?.main_branch_id;
  const nodes = map.data?.nodes ?? [];
  const currentById = new Map(nodes.map((node) => [node.id, node]));
  const differences = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.diff_vs_baseline && node.diff_vs_baseline !== 'unchanged')
      differences.set(node.id, [node.diff_vs_baseline]);
  }
  const selected = nodes.find(node => node.id === selectedId) ?? nodes[0];
  const adopted = selected ? map.data?.node_adoptions?.[selected.id] : undefined;
  const navigate=useNavigate();
  const binding=useRef<{id:string;controller:AbortController}|null>(null);
  const [bindingBusy,setBindingBusy]=useState(false);
  useEffect(()=>{
    setBindingBusy(false);
    return ()=>{binding.current?.controller.abort();binding.current=null};
  },[selected?.id,branch,fixed]);
  const receiveExperiment = useCallback(() => { if (!fixed) setRefresh(version => version + 1); }, [fixed]);
  useExperimentUpdates(taskId, branch, receiveExperiment);
  const [seriesRetry,retrySeries]=useState(0);
  const series=useResource<Series[]>(!fixed&&branch&&selected?.experiment_summary?.series_count?
    base+'/experiment-series?'+new URLSearchParams({branch_id:branch,target_node_id:selected.id}):null,`${refresh}:${seriesRetry}`);
  const attempts=useResource<Attempts>(!fixed&&branch&&selected?base+'/experiments?branch_id='+encodeURIComponent(branch):null,refresh);
  const experimentHref=!fixed&&branch?(id:string)=>experimentLink(taskId,branch,id):undefined;
  const branchArchived = Boolean(task.data?.viewed_branch_archived);
  const editable = !fixed && !branchArchived && task.data?.status === 'open' && task.data.head.id === map.data?.revision_id;
  const lockLabel = fixed
    ? '冻结快照 · 只读'
    : branchArchived
      ? '已归档分支 · 只读'
      : task.data?.status === 'completed'
        ? '已验收锁定 · 请开启新一轮'
        : task.data?.status === 'awaiting_acceptance'
          ? '待验收已锁定 · 退回修订后可编辑'
          : task.data && task.data.status !== 'open'
            ? '当前状态只读'
            : '';
  const draftKey = branch && selected ? branch + ':' + selected.id : '';
  const draft = drafts[draftKey];
  const inline = editable && Boolean(edit?.inline && edit.node?.id === selected?.id);

  useEffect(() => {
    setSelected(anchor);
    setEdit(null);
  }, [anchor, effectiveBranch]);
  useEffect(() => {
    setEdit(null);
  }, [fixed]);
  useEffect(() => {
    if (!anchor || !map.data?.nodes.some((node) => node.id === anchor)) return;
    const target = [...(mapArea.current?.querySelectorAll<HTMLElement>('[data-map-node]') ?? [])]
      .find((item) => item.dataset.mapNode === anchor);
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [anchor, map.data, view]);

  function chooseNode(id: string) {
    setSwitching(false);
    if (isCompanionWindow()) setQuery({ ...Object.fromEntries(query), node: id });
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

  function afterWrite() {
    setRefresh(value => value + 1);
    setEdit(null);
    onChanged?.();
  }

  async function quickStatus(status: ResearchNode['status']) {
    if (!editable || !selected || !task.data || !map.data || statusSaving || status === selected.status) return;
    const { id, parent_id, required, question, criteria, reason, conclusion, details, evidence_ids, related, ruled_out } = selected;
    const body = {
      expected_control_version: task.data.control_version,
      expected_revision_id: map.data.revision_id,
      ...(branch && branch !== writingBranchId ? { branch_id: branch } : {}),
      operation: { action: 'save', node: {
        id, parent_id, required, question, criteria, reason, conclusion, details, evidence_ids, related, status, ruled_out,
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

  const preview = usePreviewTabs([taskId, effectiveBranch, fixed].join(':'));
  const folded = Boolean(preview.active && !preview.narrow && view === 'tree');
  const [switching, setSwitching] = useState(false);
  if (!folded && switching) setSwitching(false);
  const required = nodes.filter((item) => item.required);
  const resolvedCount = required.filter((item) => item.status === 'resolved').length;
  const workbench = task.data?.workbench;
  const latest = workbench?.latest_delivery;
  const git = workbench?.git;
  const dirty = git?.uncommitted_total ?? 0;
  const ref = git?.latest_commit_short_hash ?? map.data?.baseline_commit?.short_hash;
  const statusClass = 'button button-secondary button-compact text-xs ' + (dirty
    ? 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]' : 'border-[#cde0d8] bg-[#eef5f2] text-brand');
  const statusLabel = <><GitBranch size={13} aria-hidden="true" />
    {git?.branch_name ?? task.data?.viewed_branch_name ?? task.data?.write_branch_name ?? 'main'} · {ref ? '#' + ref : '未提交'}
    {dirty ? ' + ' + dirty + ' 处未提交变更' : ref ? ' · 工作区干净' : ' · 待首次提交'} <span aria-hidden="true">↗</span></>;
  const branches = useResource<BranchConversationList>(embedded ? null : base + '/branches', refresh);
  const branchConversation = resolveBranchConversation(branch, branches, task.data?.control_version);
  const currentChat = embedded
    ? activeConversationId ?? (activeConversationBlocked === undefined && branch === writingBranchId ? task.data?.home_conversation_id : null)
    : branchConversation.id;
  const conversationBlocked = embedded
    ? activeConversationBlocked ?? (currentChat ? '' : '正在核对分支会话')
    : branchConversation.blocked;
  useExperimentStream(!isCompanionWindow() && !embedded && !fixed ? currentChat : null);
  const reason = !editable ? lockLabel || '当前主题暂不可编辑'
    : attempts.data?.enabled === false ? '当前部署未启用独立实验沙箱' : conversationBlocked;
  async function startExperiment(){
    if(reason||bindingBusy||!task.data||!branch||!selected) return;
    setError('');
    binding.current??={id:crypto.randomUUID(),controller:new AbortController()};
    const request=binding.current;
    setBindingBusy(true);
    try {
      const id=currentChat??(await bindResearchConversation(task.data,request.id,{mode:'new',branch_id:branch},request.controller.signal)).conversation.id;
      if(!request.controller.signal.aborted) navigate('/chat/'+encodeURIComponent(id)+'?'+new URLSearchParams({followup_node:selected.id,followup_intent:'experiment'}));
    }catch(e){
      if(request.controller.signal.aborted) return;
      setError(messageOf(e));
      if(e instanceof ApiError && e.status===409){
        binding.current=null;
        setRefresh(version=>version+1);
        onChanged?.();
      }
    }finally{if(!request.controller.signal.aborted)setBindingBusy(false)}
  }
  const branchSuffix = effectiveBranch ? `&branch=${encodeURIComponent(effectiveBranch)}` : '';
  const shortTitle = task.data ? displayResearchTitle(task.data.title, 36) : '研发工作台';

  return <PreviewSplit preview={preview} backLabel="返回地图"><div className={embedded ? 'min-w-0' : 'mx-auto max-w-6xl'}>
    {!embedded && <BackLink to={researchPath(taskId)}>返回研发任务</BackLink>}
    {!embedded && <WorkbenchHeading title="研究地图" eyebrow={shortTitle} />}
    <header className="mb-3 grid gap-3 rounded-xl border border-line bg-white p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {!fixed && (onShowVersions
            ? <Button type="button" className={statusClass} onClick={onShowVersions}>{statusLabel}</Button>
            : <Link className={statusClass} to={researchPath(taskId) + '?tab=commits' + branchSuffix}>{statusLabel}</Link>)}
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
          {fixed && <>
            {map.data?.branch_id &&
              <Link className="button button-secondary text-xs"
                to={researchPath(taskId) + revisionSuffix(map.data.branch_id) + '/' + encodeURIComponent(fixed)}>
                查看固定简报
              </Link>}
            <Button type="button" className="button-secondary text-xs" onClick={() => setQuery({})}>返回当前工作区</Button>
          </>}
          {!fixed && lockLabel && (
            <span className="rounded-full border border-[#eed7ab] bg-[#fef8ec] px-2.5 py-0.5 text-[11px] font-medium text-[#80551d]">
              {lockLabel}
            </span>
          )}
          {!fixed && <Button type="button" className="text-xs" disabled={!editable} onClick={() => setEdit({ node: null })}>
            <Plus size={14} aria-hidden="true" /> 新增主题
          </Button>}
        </div>
      </div>
    </header>
    {latest && !fixed && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-3 text-xs text-brand">
      <span><strong>当前成果锚点</strong> · {latest.title}</span>
      <Link className="button button-compact text-xs" to={researchPath(taskId) + '?tab=deliveries&delivery=' + encodeURIComponent(latest.id) + branchSuffix}>
        {latest.status === 'submitted' ? '查看并验收成果 ↗' : '查看研发成果 ↗'}
      </Link>
    </div>}
    <ErrorBox message={error || task.error || map.error || attempts.error} />
    {view === 'graph' && task.data && !map.loading && <div ref={mapArea} className="mb-4 min-w-0">
      <ResearchMapGraph nodes={nodes} taskTitle={task.data.title} changes={differences}
        selectedId={selected?.id} onSelect={chooseNode} experimentHref={experimentHref} />
    </div>}
    {folded && selected && <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#cde0d8] bg-[#eef5f2] px-3 py-2 text-[12.5px] text-brand">
        <span className="min-w-0 truncate">已自动收起左侧主题树 · 当前：<strong>{selected.question}</strong></span>
        <Button variant="secondary" compact aria-expanded={switching} onClick={() => setSwitching(!switching)}>
          {switching ? '收起主题列表' : '切换主题 (' + nodes.length + ')'}
        </Button>
      </div>
      {switching && <div className="mb-3 grid max-h-[40vh] gap-1.5 overflow-auto rounded-xl border border-line p-2.5 shadow-md">
        {nodes.map(item => <button type="button" key={item.id} aria-pressed={item.id === selected.id}
          className="rounded-lg border border-line p-2 text-left text-[13px] hover:bg-canvas aria-pressed:bg-[#eef5f2] [overflow-wrap:anywhere]"
          onClick={() => chooseNode(item.id)}>{item.question}</button>)}
      </div>}
    </>}
    <div className={!folded && selected && view === 'tree' ? 'grid items-start gap-5 lg:grid-cols-[340px_minmax(0,1fr)]' : 'grid items-start gap-5'}>
      {!folded && (view === 'tree' || map.loading) && <div className="min-w-0 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto scrollbar-subtle">
      <WorkbenchPanel title="研究主题"
        description={map.data ? '版本 ' + map.data.number : undefined}>
        <div ref={mapArea} className="-mx-5 md:-mx-6">
          {task.data && !map.loading && <ResearchMapCanvas nodes={nodes} taskTitle={shortTitle}
            className="px-5 md:px-6" changes={differences} selectedId={selected?.id} onSelect={chooseNode} experimentHref={experimentHref} />}
        </div>
        {(map.loading) && <p className="flex items-center gap-2 text-sm text-control">
          <MapIcon size={16} aria-hidden="true" />
          正在读取地图…
        </p>}
      </WorkbenchPanel>
      </div>}
      {selected && <div className={preview.active && !preview.narrow ? 'min-w-0' : 'min-w-0 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto scrollbar-subtle'}>
      <WorkbenchPanel title="主题详情">
          <div className="sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-white p-2">
            {!fixed && !inline && <>
              {editable && <Select aria-label="快捷修改主题状态" value={selected.status} disabled={statusSaving || map.loading || task.loading}
                onValueChange={(status) => void quickStatus(status as ResearchNode['status'])}>
                {Object.entries(nodeStatuses).map(([value, label]) => <Select.Option key={value} value={value}>{label}</Select.Option>)}
              </Select>}
              <Button type="button" className="button-secondary button-compact text-xs text-brand"
                disabled={!editable} onClick={() => setEdit({ node: selected, inline: true })}>编辑主题</Button>
            </>}
            {lockLabel && !inline && (
              <span className="rounded-full border border-[#eed7ab] bg-[#fef8ec] px-2 py-0.5 text-[11px] font-medium text-[#80551d]">
                {lockLabel}
              </span>
            )}
            {currentChat && <Link className="button button-secondary button-compact text-xs"
              to={'/chat/' + encodeURIComponent(currentChat) + '?followup_node=' + encodeURIComponent(selected.id) + (fixed ? '&followup_revision=' + encodeURIComponent(fixed) : '')}>
              在聊天中追问
            </Link>}
            {!inline && <Button variant="secondary" compact title={reason} disabled={!!reason||bindingBusy} onClick={()=>void startExperiment()}>
              <FlaskConical size={13}/>在对话中发起实验</Button>}
            {!inline && reason && reason === conversationBlocked &&
              <span className="text-xs text-muted" role="status">{conversationBlocked}</span>}
            {editable && !inline && <>
              <Button type="button" className="button-secondary button-compact text-xs" onClick={() => setEdit({ node: null, parentId: selected.id })}>添加子主题</Button>
              <Button type="button" className="button-secondary button-compact text-xs text-danger" onClick={() => setEdit({ node: selected, remove: true })}>移除</Button>
            </>}
          </div>
          <NodeDetail key={selected.id} node={selected} series={series.data??undefined} taskId={taskId} branchParam={effectiveBranch} nodes={nodes} onSelect={chooseNode}
            seriesLoading={series.loading} seriesError={series.error} onRetrySeries={()=>retrySeries(value=>value+1)} metadataOnly={inline} preview={preview} />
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
      </WorkbenchPanel>
      </div>}
    </div>
    {edit && !edit.inline && task.data && map.data && <ResearchNodeEditor task={task.data} map={map.data} node={edit.node}
      parentId={edit.parentId} remove={edit.remove} onSaved={(next) => {
        if (edit.remove) clearDraft();
        else if (!edit.node) setSelected(next?.nodes.find((node) => !currentById.has(node.id))?.id);
        afterWrite();
      }}
      onClose={() => setEdit(null)} onConflict={() => setRefresh(value => value + 1)} />}
  </div></PreviewSplit>;
}

export function ResearchMapPage() {
  const { taskId } = useParams();
  const [query, setQuery] = useSearchParams();
  return taskId ? <ResearchMapScreen key={taskId+':'+query.get('branch')} taskId={taskId} query={query} setQuery={setQuery} /> : null;
}

/** 会话内浏览地图使用局部参数，避免改变会话锚点或丢失草稿。 */
export function EmbeddedResearchMap({ taskId, branchId, activeConversationId, activeConversationBlocked, initialNodeId, workbenchQuery, onWorkbenchQuery, onChanged }: {
  taskId: string;
  branchId?: string;
  activeConversationId?: string | null;
  activeConversationBlocked?: string;
  initialNodeId?: string;
  workbenchQuery?: URLSearchParams;
  onWorkbenchQuery?: (next: Record<string, string>) => void;
  onChanged?: () => void;
}) {
  const [query, setQuery] = useState<Record<string, string>>({});
  const effective = workbenchQuery ?? new URLSearchParams(query);
  return <ResearchMapScreen key={`${taskId}:${branchId ?? ''}`} taskId={taskId} branchId={branchId}
    activeConversationId={activeConversationId} activeConversationBlocked={activeConversationBlocked}
    query={effective} setQuery={onWorkbenchQuery ?? setQuery} initialNodeId={initialNodeId} onChanged={onChanged}
    onShowVersions={onWorkbenchQuery ? () => onWorkbenchQuery({ tab: 'commits' }) : undefined} embedded />;
}
