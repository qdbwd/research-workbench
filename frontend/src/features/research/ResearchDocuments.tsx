import { useId, useRef, useState } from 'react';
import { Download, Pencil } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ApiError, api, messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ScrollPanel } from '../../shared/ui/ScrollPanel';
import { Select } from '../../shared/ui/Select';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi, researchExport, type MaterialCategory, type ResearchDocuments as Documents,
  type ResearchMaterial, type ResearchTask } from './api';

const categories: Record<MaterialCategory, string> = {
  raw: '原始资料', note: '调研笔记', experiment: '实验数据', reference: '参考文档',
};
const categoryKeys = Object.keys(categories) as MaterialCategory[];
export function planBaselineLabel(status: string | undefined, version: number | undefined, hasBody: boolean) {
  const hasPlan = (version ?? 0) > 0 || hasBody;
  // 不为异常的无版本正文虚构版本号，更不把未创建的计划展示成 v0。
  const name = (version ?? 0) > 0 ? 'PLAN.md v' + version : 'PLAN.md（已有正文）';
  if (status === 'planning') return '待批准提案';
  if (status === 'revision_pending') return hasPlan ? name + '（修订待批）' : '待批准提案';
  if (hasPlan) return name;
  return status === 'skipped' ? '已跳过计划（可手动补写）' : '尚未创建（可手动补写）';
}
const documents: { key: keyof Documents; name: string; description: string }[] = [
  { key: 'research_rules_md', name: 'RESEARCH_RULES.md',
    description: '创建任务时自动按默认研发守则初始化，可在对话中请助手定制，也可手动微调。' },
  { key:'plan_md',name:'PLAN.md',description:'研究计划与独立验收考纲。批准提案后写入；人工保存后升级版本，并随工作区导出。' },
  { key: 'handoff_md', name: 'HANDOFF.md',
    description: '交接文档。受管区在提交 / 交付 / 新开会话时自动同步，新会话前两轮自动加载，人工精修区永不覆盖。' },
];

export function ResearchZipLink({ task, branch, commit, children }: {
  task: string; branch: string; commit?: string; children: string;
}) {
  return <a className="button button-secondary button-compact max-w-full text-xs text-brand"
    href={researchExport(task, branch, commit)}>
    <Download size={14} className="shrink-0" aria-hidden="true" /><span className="min-w-0 break-words">{children}</span>
  </a>;
}

type Editing = { document: (typeof documents)[number]; value: string } | { material: ResearchMaterial };

function EditResearchMetadata({ task, editing, onClose, onChanged, onRefresh }: {
  task: ResearchTask; editing: Editing; onClose: () => void; onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const document = 'document' in editing ? editing.document : null;
  const isPlan=document?.key==='plan_md';
  const material = 'material' in editing ? editing.material : null;
  const emptyPlanHint = useId();
  const [value, setValue] = useState('value' in editing ? editing.value : material?.note ?? '');
  const [category, setCategory] = useState<MaterialCategory>(material?.category ?? 'raw');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const [branchId] = useState(task.head.branch_id);
  const [expected, setExpected] = useState({ expected_revision_id: task.head.id, expected_control_version: task.control_version });
  const request = useRef<{ signature: string; id: string } | null>(null);
  const writingBranchId = task.write_branch_id ?? task.main_branch_id;
  async function confirm() {
    if (busy || stale || isPlan&&!value.trim()) return;
    const branchPart = branchId && branchId !== writingBranchId ? { branch_id: branchId } : {};
    const payload = document
      ? { [document.key]: value, ...branchPart }
      : { source_version_id: material?.source_version_id, category, note: value, ...branchPart };
    const signature = JSON.stringify([expected, payload]);
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      const updated = await send<ResearchTask>(researchApi(task.id) + (document ? '/docs' : '/materials'),
        { ...expected, ...payload, operation_id: request.current.id });
      onChanged(updated);
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && failure.status === 409);
    } finally { setBusy(false); }
  }
  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      const url = branchId && branchId !== writingBranchId
        ? `${researchApi(task.id)}?branch_id=${encodeURIComponent(branchId)}`
        : researchApi(task.id);
      const latest = await api<ResearchTask>(url);
      if (latest.head.branch_id !== branchId) {
        setError('目标分支已变化。请回到原分支后重试，当前编辑仍保留。');
        return;
      }
      setExpected({ expected_revision_id: latest.head.id, expected_control_version: latest.control_version });
      setStale(false);
      setError('');
      onRefresh();
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }
  return <Dialog title={document ? `定制 ${document.name}` : '编辑材料分类与备注'} busy={busy}
    size={document ? 'wide' : 'narrow'} onClose={onClose} footer={<>
      <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
      {stale ? <Button type="button" disabled={busy} onClick={() => void refresh()}>刷新分支</Button>
        : <Button type="button" disabled={busy||(isPlan&&!value.trim())} onClick={() => void confirm()}>{document ? '保存文档修订' : '保存分类与备注'}</Button>}
    </>}>
    <div className="grid gap-3">
      <p className="m-0 text-xs text-control">{document ? '保存后追加不可变修订，不影响其他分支。'
        : '仅对当前研发任务生效，不修改全局材料库原件。'}</p>
      {material && <>
        <strong className="break-words text-sm">{material.title}</strong>
        <label className="m-0 grid gap-1 text-sm font-semibold">材料分类（任务内视图）
          <Select aria-label="材料分类" value={category} disabled={busy}
            onValueChange={(next) => setCategory(next as MaterialCategory)} className="w-full [&>button]:w-full">
            {categoryKeys.map((key) => <Select.Option key={key} value={key}>{categories[key]}</Select.Option>)}
          </Select>
        </label>
      </>}
      <label className="m-0 grid min-w-0 gap-1 text-sm font-semibold">
        {document ? '文档正文（Markdown，≤ '+(isPlan?12000:8000)+' 字）' : '研发备注（最多 500 字，同步写入 ZIP 索引）'}
        <textarea aria-label={document ? 'Markdown 正文' : '研发备注'} value={value} maxLength={document ? isPlan?12000:8000 : 500}
          aria-describedby={isPlan&&!value.trim()?emptyPlanHint:undefined}
          rows={document ? 11 : 4} disabled={busy} onChange={(event) => setValue(event.target.value)}
          className={document ? 'min-h-60 font-mono' : ''} />
      </label>
      {isPlan&&!value.trim()&&<p id={emptyPlanHint} role="alert" className="m-0 text-xs text-control">研究计划正文不能为空。</p>}
      <ErrorBox message={error} />
    </div>
  </Dialog>;
}

export function ResearchFixedDocuments({ task, onChanged, onRefresh, planStatus, planBaseline }: {
  task: ResearchTask; planStatus?: string; planBaseline?: string; onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const [params,setParams]=useSearchParams();
  const routeState=useLocation().state;
  const choice=params.get('doc'),selected=choice==='plan_md'||choice==='handoff_md'?choice:'research_rules_md';
  function setSelected(key:keyof Documents){setParams(prev=>{const p=new URLSearchParams(prev);p.set('doc',key);return p},{replace:true,state:routeState})}
  const [filter, setFilter] = useState<MaterialCategory | 'all'>('all');
  const [editing, setEditing] = useState<Editing | null>(null);
  const selectedDocument = documents.find((entry) => entry.key === selected) ?? documents[0];
  const content = task.head.state[selected] ?? task.workbench?.documents?.[selected] ?? '';
  const projected = new Map(task.workbench?.materials?.map((item) => [item.source_version_id, item]));
  const materials: ResearchMaterial[] = (task.head.state.material_refs ?? []).map((material) => ({
    available: true, category: 'raw', source_kind: null, note: '',
    ...projected.get(material.source_version_id), ...material,
  }));
  const visible = filter === 'all' ? materials : materials.filter((item) => item.category === filter);
  const archived = Boolean(task.viewed_branch_archived);
  const canEdit = task.status === 'open' && !archived;
  const lockHint = archived
    ? '已归档分支 · 只读'
    : task.status === 'completed'
      ? '已验收锁定 · 开启新一轮后可编辑'
      : task.status === 'awaiting_acceptance'
        ? '待验收写锁 · 退回修订后可编辑'
        : task.status !== 'open'
          ? '当前状态只读 · 暂不可编辑'
          : '';
  const isPlan=selected==='plan_md',status=planStatus ?? task.head.state.plan_status;
  const planLock=isPlan&&['planning','revision_pending'].includes(status??'');
  const docHint=lockHint||(planLock?(status==='revision_pending'?'研究计划修订待批，请在原对话中核对提案。':'计划待批准，请在原对话中核对提案。'):'');
  return <>
    <section data-research-controls className="grid min-w-0 gap-2.5 rounded-[14px] border border-line bg-white p-4" aria-label="研发固定文档">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="m-0 text-sm font-semibold">研发固定文档</h2>
          <div role="group" aria-label="切换固定文档" className="flex min-w-0 flex-wrap gap-0.5 rounded-[10px] border border-line bg-canvas p-0.5">
            {documents.map((entry) => <button key={entry.key} type="button" aria-pressed={entry.key === selected}
              className="rounded-lg px-2 py-1 font-mono text-xs text-control aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:text-brand aria-pressed:shadow-sm"
              onClick={() => setSelected(entry.key)}>{entry.name}</button>)}
          </div>
          {selected === 'handoff_md' && (
            <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand">
              受管区在提交 / 交付 / 新开会话自动同步
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {docHint && (
            <span id="research-document-lock" className="rounded-full border border-[#eed7ab] bg-[#fef8ec] px-2.5 py-0.5 text-[11px] font-medium text-[#80551d]">
              {docHint}
            </span>
          )}
          <Button type="button" variant="secondary" compact disabled={!canEdit||planLock} aria-describedby={docHint?'research-document-lock':undefined}
            aria-label={isPlan?'编辑研究计划':selected === 'handoff_md' ? '编辑交接文档' : '编辑研发工作守则'}
            onClick={() => setEditing({ document: selectedDocument, value: content })}>
            <Pencil size={13} aria-hidden="true" />编辑定制
          </Button>
        </div>
      </div>
      <p className="m-0 text-xs text-muted">{selectedDocument.description}</p>
      {isPlan&&<span className="text-xs text-control tabular-nums">{planBaseline ?? planBaselineLabel(status,task.head.state.plan_version,Boolean(content.trim()))}</span>}
      <pre className="scrollbar-subtle m-0 max-h-60 min-w-0 overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-canvas p-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
        {content || '暂无文档内容。'}
      </pre>
    </section>
    <section className="grid min-w-0 gap-2.5 rounded-[14px] border border-line bg-white p-4" aria-label="固定锚定资料与分类整理">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold">固定锚定资料（{materials.length} 份）</h2>
        <span className="text-xs text-muted">分类与备注仅作用于当前研发任务</span>
      </div>
      <div role="group" aria-label="按材料分类筛选" className="flex flex-wrap gap-1.5">
        {(['all', ...categoryKeys] as const).map((key) => <button key={key} type="button" aria-pressed={filter === key}
          className="rounded-full border border-line bg-white px-2.5 py-1 text-xs text-control aria-pressed:border-[#cde0d8] aria-pressed:bg-[#eef5f2] aria-pressed:text-brand"
          onClick={() => setFilter(key)}>{key === 'all' ? '全部' : categories[key]} <span className="ml-0.5 text-muted">
            {key === 'all' ? materials.length : materials.filter((item) => item.category === key).length}
          </span></button>)}
      </div>
      <ScrollPanel title="固定锚定资料列表" compact hideHeader>
        {visible.map((material) => <div key={material.source_version_id}
          className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-b border-line px-3 py-2.5 last:border-b-0">
          <div className="min-w-0 flex-1 break-words text-xs [overflow-wrap:anywhere]">
            <span className="mr-2 rounded-full border border-line bg-canvas px-1.5 py-0.5 text-[11px] text-control">{categories[material.category]}</span>
            {material.available
              ? <Link className="font-semibold text-brand hover:underline" to={`/sources/${encodeURIComponent(material.source_id)}?version=${encodeURIComponent(material.source_version_id)}`}>{material.title}</Link>
              : <span className="text-muted">{material.title} · 已不可用</span>}
            <p className="mt-1 mb-0 text-muted">格式：{material.source_kind ?? '未知'} · 固定版本 {material.source_version_id}</p>
            {material.note && <p className="mt-1 mb-0 whitespace-pre-wrap text-control">{material.note}</p>}
          </div>
          <Button type="button" variant="secondary" compact disabled={!canEdit} onClick={() => setEditing({ material })}>分类/备注</Button>
        </div>)}
        {!visible.length && <p className="m-0 p-4 text-center text-xs text-muted">此分类暂无固定资料。</p>}
      </ScrollPanel>
    </section>
    {editing && <EditResearchMetadata task={task} editing={editing} onClose={() => setEditing(null)}
      onChanged={onChanged} onRefresh={onRefresh} />}
  </>;
}
