import { formatDateTime } from '../../shared/utils/datetime';
import { EvaluationHistory } from './EvaluationHistory';
import { isCompanionWindow } from '../../shared/companion/bridge';
import { useWorkspace } from '../../shared/state/workspace';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ArrowUpRight, ChevronDown, Download, FileCheck, GitFork, Map as MapIcon, Sparkles } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { notifyConversationDirectory } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox, Markdown, ObjectLink } from '../../shared/ui/components';
import { Select } from '../../shared/ui/Select';
import { PreviewSplit, usePreviewTabs } from '../chat/preview/usePreviewTabs';
import { researchApi, researchPath, type ResearchTask } from './api';
import { nodeStatuses, type MapEvidence, type ResearchMap } from './mapApi';

type ReviewAction = 'accept' | 'request_changes';
type Delivery = {
  id: string;
  branch_id: string;
  branch_name: string;
  branch_archived: boolean;
  source_revision_id: string;
  submit_run_id: string;
  status: string;
  drain_state: string;
  acceptance_commit_id?: string | null;
  acceptance_commit_short_hash?: string | null;
  acceptance_commit_number?: number | null;
  knowledge_draft_id?: string | null;
  evidence: MapEvidence[];
  blockers: { kind: string; id: string; status: string }[];
  content: {
    title: string;
    diagnosis: string;
    recommendations: string;
    limitations: string;
    materials: { source_id: string; source_version_id: string; title: string }[];
  };
  review_reason: string | null;
  created_at: string;
};

const statuses: Record<string, string> = {
  finalizing: '正在收尾', blocked: '收尾受阻', submitted: '待验收',
  accepted: '已通过验收', changes_requested: '已要求修订', superseded: '已被新版取代',
};

const sections = (delivery: Delivery) => [
  ['核心诊断', delivery.content.diagnosis],
  ['落地建议', delivery.content.recommendations],
  ['已知局限与二期延伸方向', delivery.content.limitations],
] as const;

function exportMarkdown(delivery: Delivery) {
  const body = sections(delivery).filter(([, value]) => value)
    .map(([label, value]) => '## ' + label + '\n\n' + value);
  const activeEvidence = delivery.evidence.filter((item) => item.available && Boolean(item.url));
  if (activeEvidence.length) {
    body.push('## 固定依据\n\n' + activeEvidence.map((item) =>
      '- [' + (item.title ?? '固定依据').replace(/[[\]]/g, '') + '](' + item.url + ')',
    ).join('\n'));
  }
  return '# ' + delivery.content.title + '\n\n' + body.join('\n\n') + '\n';
}

function downloadMarkdown(delivery: Delivery) {
  const href = URL.createObjectURL(new Blob([exportMarkdown(delivery)], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = href;
  const filename = Array.from(delivery.content.title, (letter) => letter.charCodeAt(0) < 32 ? '-' : letter).join('');
  link.download = filename.replace(/[<>:"/\\|?*]/g, '-').slice(0, 150) + '.md';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function ResearchDeliveries({ task, branchId }: { task: ResearchTask; branchId?: string }) {
  const query = branchId ? `?tab=deliveries&branch=${encodeURIComponent(branchId)}` : '?tab=deliveries';
  return <Link to={researchPath(task.id) + query} className="button button-secondary text-xs">
    <FileCheck size={14} aria-hidden="true" /> 研发成果
  </Link>;
}

type RestartAttempt = { name: string; fork: string; restart: string; control: number; branch?: string };

function DeliveryBody({ selected, task, onChanged, onRefresh, onSelectBranch, restartAttempts }: {
  selected: Delivery;
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
  onRefresh: () => void;
  onSelectBranch?: (branchId: string) => void;
  restartAttempts: RefObject<Map<string, RestartAttempt>>;
}) {
  const [params, setParams] = useSearchParams();
  const { state: routeState } = useLocation();
  const triggered = params.get('action');
  const preview = usePreviewTabs(task.id + ":" + selected.id);
  const [showMap, setShowMap] = useState(false);
  const [revise, setRevise] = useState(false);
  const [reason, setReason] = useState('');
  const [acceptNote, setAcceptNote] = useState('');
  const [expandedEvidenceGroup, setExpandedEvidenceGroup] = useState<string | null>(null);
  const [exit, setExit] = useState<'draft' | 'restart' | null>(null);
  const [branchName, setBranchName] = useState(() => restartAttempts.current.get(selected.id)?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draftId, setDraftId] = useState<string | null>(null);
  const effectiveDraftId = draftId ?? selected.knowledge_draft_id ?? null;
  const reviewKey = useRef<{ signature: string; key: string } | null>(null);
  const draftKey = useRef<string | null>(null);
  const branchCreated = Boolean(restartAttempts.current.get(selected.id)?.branch);
  const formId = useId();
  const base = researchApi(task.id);
  const path = base + '/deliveries/' + encodeURIComponent(selected.id);
  const accepted = selected.status === 'accepted';
  const otherBranch = selected.branch_id !== (task.write_branch_id ?? task.main_branch_id);
  const canReview = selected.status === 'submitted' && !selected.branch_archived && (
    task.status === 'open' || task.status === 'awaiting_acceptance' || (otherBranch && task.status === 'completed')
  );
  const canRestart = accepted && Boolean(selected.acceptance_commit_id && task.home_conversation_id &&
    (task.status === 'completed' || task.status === 'closed'));
  const restartDisabledReason = !accepted
    ? '成果通过验收后才可开启新一轮研发'
    : task.status !== 'completed' && task.status !== 'closed'
      ? '当前研发任务仍在进行中，仅在任务结案后可基于验收里程碑开启新一轮'
      : !selected.acceptance_commit_id || !task.home_conversation_id
        ? '缺少验收里程碑提交或主会话记录，无法开启新一轮'
        : undefined;
  const snapshot = useResource<ResearchMap>(showMap ? base + '/map?revision_id=' + selected.source_revision_id : null);
  useEffect(() => {
    if (triggered === 'draft' || triggered === 'restart') {
      setError('');
      setExit(triggered);
    } else {
      setExit(null);
    }
  }, [triggered]);

  function closeExit() {
    setExit(null);
    if (triggered) setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete('action');
      return next;
    }, { replace: true, state: routeState });
  }

  async function update(action?: ReviewAction) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action) {
        const note = (action === 'request_changes' ? reason : acceptNote).trim();
        const body = {
          action, ...(note ? { reason: note } : {}),
          source_revision_id: selected.source_revision_id, expected_control_version: task.control_version,
        };
        const signature = JSON.stringify(body);
        if (reviewKey.current?.signature !== signature) reviewKey.current = { signature, key: crypto.randomUUID() };
        await send(path + '/review', { ...body, operation_id: reviewKey.current.key });
        reviewKey.current = null;
      } else {
        await send(path + '/refresh');
      }
      setRevise(false);
      onChanged(await api<ResearchTask>(base));
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        reviewKey.current = null;
        try { onChanged(await api<ResearchTask>(base)); } catch (readError) { setError(messageOf(readError)); }
      }
    } finally {
      setBusy(false);
    }
  }

  async function createDraft() {
    if (busy || effectiveDraftId) return;
    setBusy(true);
    setError('');
    draftKey.current ??= crypto.randomUUID();
    try {
      const saved = await send<{ draft: { id: string } }>(path + '/knowledge-draft', { operation_id: draftKey.current });
      setDraftId(saved.draft.id);
      setNotice('已保存为知识库草稿，可前往审阅。');
      closeExit();
      onRefresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function restart() {
    const name = branchName.trim();
    if (!canRestart || !name || busy) return;
    let attempt = restartAttempts.current.get(selected.id);
    if (!attempt || (!attempt.branch && attempt.name !== name)) {
      attempt = { name, fork: crypto.randomUUID(), restart: crypto.randomUUID(), control: task.control_version };
      restartAttempts.current.set(selected.id, attempt);
    }
    setBusy(true);
    setError('');
    try {
      if (!attempt.branch) {
        const branch = await send<{ id: string }>(base + '/branches', {
          name: attempt.name, source_commit_id: selected.acceptance_commit_id, operation_id: attempt.fork,
        });
        attempt.branch = branch.id;
      }
      const restartedBranchId = attempt.branch;
      const next = await send<ResearchTask>(base + '/branches/' + encodeURIComponent(restartedBranchId) + '/restart', {
        operation_id: attempt.restart, expected_control_version: attempt.control,
      });
      restartAttempts.current.delete(selected.id);
      if (next.home_conversation_id) notifyConversationDirectory({ conversationId: next.home_conversation_id });
      onChanged(next);
      if (onSelectBranch) {
        setExit(null);
        onSelectBranch(restartedBranchId);
      } else {
        closeExit();
      }
      setNotice('已从验收里程碑开启新一轮研发。');
    } catch (failure) {
      setError(messageOf(failure));
      if (attempt.branch && failure instanceof ApiError && failure.status === 409) {
        try {
          const next = await api<ResearchTask>(base);
          onChanged(next);
          if (next.status === 'completed' || next.status === 'closed') {
            attempt.control = next.control_version;
            attempt.restart = crypto.randomUUID();
          }
        } catch (readError) { setError(messageOf(readError)); }
      }
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(exportMarkdown(selected));
      setNotice('已复制 Markdown。');
    } catch (failure) { setError(messageOf(failure)); }
  }

  const readingPath = researchPath(task.id) + '?tab=map&branch=' + encodeURIComponent(selected.branch_id)
    + '&revision=' + encodeURIComponent(selected.source_revision_id);
  const draftLink = effectiveDraftId ? '/knowledge/reviews/' + encodeURIComponent(effectiveDraftId) : null;

  const git = task.workbench?.git;
  const milestone = selected.acceptance_commit_short_hash ? "#"+selected.acceptance_commit_short_hash : selected.acceptance_commit_number != null ? "C"+selected.acceptance_commit_number : git?.latest_commit_id === selected.acceptance_commit_id && git?.latest_commit_short_hash
    ? `#${git.latest_commit_short_hash}`
    : git?.latest_commit_id === selected.acceptance_commit_id && git?.latest_commit_number
      ? 'C' + git.latest_commit_number
      : null;

  // 按 source_version_id 严格去重锚定资料；仅保留活跃且可读的固定依据摘录并按标题归组，避免已退役旧项刷屏。
  const uniqueMaterials = Array.from(
    new Map(selected.content.materials.map((item) => [item.source_version_id, item])).values(),
  );
  const activeEvidence = selected.evidence.filter((item) => item.available && Boolean(item.url));
  const evidenceGroups = Array.from(
    activeEvidence.reduce((map, item) => {
      const title = item.title ?? '固定依据';
      const list = map.get(title) ?? [];
      list.push(item);
      map.set(title, list);
      return map;
    }, new Map<string, MapEvidence[]>()),
  );

  return <PreviewSplit preview={preview} backLabel="返回成果">
  <article className="grid min-w-0 gap-4 rounded-2xl border border-line bg-white p-4 md:p-5">
    <header className="grid gap-3 border-b border-line pb-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
            <span role="status" className={'rounded-full border px-2.5 py-0.5 font-semibold ' + (accepted
              ? 'border-[#cde0d8] bg-[#eef5f2] text-brand' : 'border-[#fde68a] bg-[#fef3c7] text-[#92400e]')}>
              {statuses[selected.status] ?? selected.status}{milestone && ' · 提交 ' + milestone}
            </span>
            <span className="rounded-full border border-line bg-canvas px-2.5 py-0.5">
              分支 {selected.branch_name} · {uniqueMaterials.length} 份锚定资料{activeEvidence.length > 0 && <> · {activeEvidence.length} 条证据摘录</>}
            </span>
          </div>
          <h2 className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">{selected.content.title}</h2>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button className="button-secondary text-xs" onClick={() => void copy()}>复制 Markdown</Button>
          <Button className="button-secondary text-xs" onClick={() => downloadMarkdown(selected)}><Download size={13} /> 下载 .md</Button>
          {draftLink ? <Link className="button button-secondary text-xs" to={draftLink}>审阅知识草稿 ↗</Link>
            : <Button className="button-secondary text-xs text-brand" disabled={!accepted || busy}
              onClick={() => void createDraft()}><Sparkles size={13} /> 转为知识库草稿</Button>}
          {accepted && (<>
            <Button variant="secondary" className="text-xs" aria-describedby={!canRestart?"restart-"+selected.id:undefined} disabled={!canRestart} title={restartDisabledReason} onClick={() => { setError(''); setExit('restart'); }}>
              <GitFork size={13} aria-hidden="true" /> 基于本次验收开启新一轮
            </Button>{!canRestart && <small id={'restart-'+selected.id} className="text-muted">{restartDisabledReason}</small>}
          </>)}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button className="button-secondary button-compact text-xs text-brand" aria-expanded={showMap} onClick={() => setShowMap(!showMap)}>
          <MapIcon size={14} aria-hidden="true" /> {showMap ? '收起支撑本成果的研究地图快照' : '查看支撑本成果的研究地图快照'}
          <ChevronDown size={13} className={showMap ? 'rotate-180' : ''} aria-hidden="true" />
        </Button>
        <Link to={readingPath} className="button button-secondary button-compact text-xs">查看固定研究版本 ↗</Link>
      </div>
      {showMap && <section className="grid gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="text-xs text-brand">冻结研究地图快照 · 只读</strong>
          <Link className="button button-secondary button-compact text-xs" to={readingPath}>在研究地图中打开只读视图 ↗</Link>
        </div>
        <ErrorBox message={snapshot.error} />
        <div className="scrollbar-subtle grid max-h-[42vh] gap-2 overflow-y-auto pr-1 md:grid-cols-3">
          {snapshot.data?.nodes.map((node) => <Link key={node.id} className="flex min-w-0 flex-col items-start gap-1.5 rounded-lg border border-line bg-white p-2.5 text-xs hover:border-brand hover:no-underline"
            to={readingPath + '&node=' + encodeURIComponent(node.id)}>
            <span className="w-fit rounded-full border border-line bg-canvas px-2 py-0.5 text-brand">{nodeStatuses[node.status]}</span>
            <strong className="[overflow-wrap:anywhere]">{node.question} <ArrowUpRight size={12} className="inline" /></strong>
            <span className="line-clamp-4 text-muted [overflow-wrap:anywhere]">{node.conclusion || node.criteria}</span>
          </Link>)}
        </div>
        {!snapshot.data?.nodes.length && !snapshot.error && <span className="text-xs text-control">{snapshot.loading ? '正在读取快照…' : '此快照没有研究议题。'}</span>}
      </section>}
    </header>

    {!exit && <ErrorBox message={error} />}
    {notice && <p role="status" className="m-0 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3 text-xs text-brand">
      {notice} {draftLink && <Link to={draftLink} className="button button-secondary button-compact ml-2 text-xs">前往审阅草稿 ↗</Link>}
    </p>}
    <EvaluationHistory key={selected.id} task={task.id} branch={selected.branch_id} delivery={selected.id}/>
    {sections(selected).filter(([, value]) => value).map(([label, value]) => <section key={label}
      className="min-w-0 rounded-xl border border-line bg-canvas p-3.5 md:p-4">
      <h3 className="m-0 flex items-center gap-2 text-[13.5px] font-semibold text-brand"><span className="size-2 rounded-full bg-brand" />{label}</h3>
      <div className="mt-2 [&_.markdown]:text-sm">
        <Markdown text={value} onOpenFile={preview.openFile} />
      </div>
    </section>)}
    {(evidenceGroups.length > 0 || uniqueMaterials.length > 0) && (
      <section className="grid gap-3 rounded-xl border border-line p-3.5" aria-label="固定依据与资料">
        {uniqueMaterials.length > 0 && (
          <div>
            <h3 className="m-0 mb-2 text-xs font-semibold text-brand">
              锚定资料（按版本去重 · {uniqueMaterials.length} 份）
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {uniqueMaterials.map((material) => (
                <ObjectLink key={material.source_version_id} onOpenFile={preview.openFile}
                  href={'/sources/' + material.source_id + '?version=' + material.source_version_id}>
                  {material.title}
                </ObjectLink>
              ))}
            </div>
          </div>
        )}
        {evidenceGroups.length > 0 && (
          <div className={uniqueMaterials.length > 0 ? 'border-t border-line pt-3' : ''}>
            <h3 className="m-0 mb-2 text-xs font-semibold text-ink">
              固定依据摘录（按资料归组计数 · 点开看具体段落）
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {evidenceGroups.map(([title, items]) => {
                const isOpen = expandedEvidenceGroup === title;
                const single = items.length === 1 ? items[0] : null;
                return (
                  <Button
                    key={title}
                    type="button"
                    variant="secondary"
                    compact
                    aria-expanded={single ? undefined : isOpen}
                    aria-describedby={single && !(single.available && single.url) ? "delivery-evidence-unavailable" : undefined}
                    disabled={single ? !(single.available && single.url) : false}
                    className={`rounded-full text-xs ${isOpen ? 'border-[#cde0d8] bg-[#eef5f2] text-brand' : ''}`}
                    onClick={event => {
                      if (single) {
                        if (single.url) preview.openFile(single.url, title, event.currentTarget);
                      } else {
                        setExpandedEvidenceGroup(isOpen ? null : title);
                      }
                    }}
                  >
                    <span className="max-w-[260px] truncate">{title}</span>
                    <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-1.5 text-[10.5px] text-brand">
                      {items.length} 条
                    </span>
                  </Button>
                );
              })}
            </div>
            {evidenceGroups.some(([, rows]) => rows.some(row => !(row.available && row.url))) && <p id="delivery-evidence-unavailable" className="m-0 mt-1 text-xs text-muted">部分摘录原文当前不可用。</p>}
            {expandedEvidenceGroup && (() => {
              const items = evidenceGroups.find(([title]) => title === expandedEvidenceGroup)?.[1] ?? [];
              if (!items.length) return null;
              return (
                <div className="mt-2.5 grid gap-1.5 rounded-xl border border-line bg-canvas p-2.5">
                  {items.map((item, idx) => (
                    <Button
                      key={item.id}
                      type="button"
                      variant="secondary"
                      compact
                      aria-describedby={!(item.available && item.url) ? "delivery-evidence-unavailable" : undefined}
                      disabled={!(item.available && item.url)}
                      className="justify-start text-left text-xs"
                      onClick={event => {
                        if (item.url) preview.openFile(item.url, expandedEvidenceGroup, event.currentTarget);
                      }}
                    >
                      <span className="shrink-0 font-mono text-muted">#{idx + 1}</span>
                      <span className="min-w-0 truncate">{item.quote || item.title || '查看摘录'}</span>
                    </Button>
                  ))}
                </div>
              );
            })()}
          </div>
        )}
      </section>
    )}
    {selected.review_reason && <p className="m-0 text-xs text-control">验收意见 · {selected.review_reason}</p>}
    {selected.blockers.length > 0 && <p className="m-0 text-xs text-control">
      仍有 {selected.blockers.length} 项运行或操作需要核对。
      <Link to={'/runs/' + selected.submit_run_id} className="button button-secondary button-compact ml-2">查看运行记录</Link>
    </p>}
    {selected.drain_state !== 'settled' && <Button className="button-secondary justify-self-start text-xs" disabled={busy}
      onClick={() => void update()}>检查收尾状态</Button>}
    {canReview && <section className="grid gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h3 className="m-0 text-sm font-semibold text-brand">人工验收决定</h3>
          <p className="mt-1 mb-0 text-xs text-control">通过后自动固定成果与研究地图的里程碑提交，下方验收备注将同步作为提交说明。</p></div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => void update('accept')}>✓ 通过验收</Button>
          <Button className="button-secondary text-danger" aria-expanded={revise} disabled={busy} onClick={() => setRevise(!revise)}>要求修订…</Button>
        </div>
      </div>
      <input type="text" value={acceptNote} maxLength={1000} disabled={busy}
        className="w-full rounded-lg border border-line bg-white px-3 py-1.5 text-[12.5px]"
        onChange={(event) => setAcceptNote(event.target.value)}
        aria-label="验收备注（可选，同步作为里程碑提交说明）" placeholder="验收备注（可选，同步作为里程碑提交说明；留空可直接通过验收）" />
      {revise && <form className="grid gap-2 rounded-lg border border-line bg-white p-3" onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim()) void update('request_changes');
      }}>
        <label className="m-0 grid gap-1 text-xs font-semibold">修订要求
          <textarea rows={3} maxLength={1000} required value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        {!reason.trim() && <small id="delivery-revision-reason" className="text-muted">请先填写修订要求。</small>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" className="button-secondary text-xs" onClick={() => setRevise(false)}>取消</Button>
          <Button type="submit" className="button-secondary text-xs text-danger" aria-describedby={!reason.trim() ? "delivery-revision-reason" : undefined} disabled={busy || !reason.trim()}>提交修订要求并解锁研发</Button>
        </div>
      </form>}
    </section>}
    {accepted && <section className="grid gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-4">
      <p className="m-0 text-[13px] font-medium text-brand">✓ 已验收通过{milestone && ' · 已固定里程碑提交 ' + milestone}</p>
      <div className="flex flex-wrap items-center gap-2">
      {draftLink ? <Link className="button button-secondary text-xs text-brand" to={draftLink}>前往审阅草稿 ↗</Link>
        : <Button className="button-secondary text-xs text-brand" disabled={busy} onClick={() => void createDraft()}>
          <Sparkles size={14} aria-hidden="true" /> 一键转为知识库草稿
        </Button>}
      <Button variant="secondary" className="text-xs" aria-describedby={!canRestart?"restart-"+selected.id:undefined} disabled={!canRestart} title={restartDisabledReason} onClick={() => { setError(''); setExit('restart'); }}>
        <GitFork size={14} aria-hidden="true" /> 基于本次验收开启新一轮研发
      </Button>
      <Button className="button-secondary text-xs" onClick={() => downloadMarkdown(selected)}><Download size={13} /> 下载 .md</Button>
      </div>
    </section>}

    {exit === 'draft' && accepted && <Dialog title="转为知识库草稿" busy={busy} onClose={closeExit} footer={<>
      <Button className="button-secondary" onClick={closeExit} disabled={busy}>取消</Button>
      {draftLink ? <Link to={draftLink} className="button">前往审阅草稿 ↗</Link>
        : <Button disabled={busy} onClick={() => void createDraft()}>转为草稿</Button>}
    </>}>
      <p className="text-sm">使用当前已验收成果及固定依据创建知识库草稿。</p>
      <ErrorBox message={error} />
    </Dialog>}
    {exit === 'restart' && canRestart && <Dialog title="基于本次验收开启新一轮研发" busy={busy} onClose={closeExit} footer={<>
      <Button className="button-secondary" onClick={closeExit} disabled={busy}>取消</Button>
      <Button type="submit" form={formId} aria-describedby={!branchName.trim() ? "delivery-restart-name" : undefined} disabled={busy || !branchName.trim()}>
        {busy ? '正在处理…' : branchCreated ? '重试开启新一轮' : '创建分支并开启新一轮'}
      </Button>
    </>}>
      <form id={formId} onSubmit={(event) => { event.preventDefault(); void restart(); }}>
        <label className="grid gap-1 text-sm font-semibold">新分支名称
          <input value={branchName} maxLength={100} required autoFocus disabled={busy || branchCreated}
            onChange={(event) => setBranchName(event.target.value)} />
        </label>
        {!branchName.trim() && <small id="delivery-restart-name" className="text-muted">请填写新分支名称。</small>}
        {branchCreated && <p role="status" className="text-sm text-control">分支已创建，点击重试继续开启新一轮</p>}
      </form>
      <ErrorBox message={error} />
    </Dialog>}
  </article>
  </PreviewSplit>;
}

/** 工作台成果历史和当前正文共用选择状态，兼容旧会话中的成果深链。 */
export function EmbeddedResearchDeliveries({ task, branchId, onSelectBranch, onChanged, onRefresh }: {
  task: ResearchTask;
  branchId?: string;
  onSelectBranch?: (branchId: string) => void;
  onChanged: (task: ResearchTask) => void;
  onRefresh?: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const [version, setVersion] = useState(0);
  const restartAttempts = useRef(new Map<string, RestartAttempt>());
  const effectiveBranch = branchId ?? params.get('branch') ?? undefined;
  const deliveriesUrl = researchApi(task.id) + '/deliveries' + (effectiveBranch ? `?branch_id=${encodeURIComponent(effectiveBranch)}` : '');
  const workspaceVersion = useWorkspace().version;
  const result = useResource<{ items: Delivery[] }>(deliveriesUrl, version + (isCompanionWindow() ? workspaceVersion : 0));
  const items = result.data?.items ?? [];
  const selectedId = params.get('delivery');
  const selected = selectedId ? items.find(({ id }) => id === selectedId) : items[0];
  // 列表按交付时间倒序。即使用户在看较早的报告，也要保留当前分支最新未绑定的评审现场。
  const latestDelivery = selected && items.find(d => d.branch_id === selected.branch_id);

  return <div className="grid min-w-0 gap-4">
    <ErrorBox message={result.error} />
    {items.length > 1 && <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-white p-3">
      <span className="text-xs text-muted">成果提交历史（{items.length}）</span>
      <Select aria-label="成果提交历史" value={selected?.id ?? ''} onValueChange={(id) =>
        setParams((previous) => {
          const next = new URLSearchParams(previous);
          next.set('tab', 'deliveries');
          next.set('delivery', id);
          return next;
        }, { replace: true })}>
        {!selected && <Select.Option value="">选择一份成果</Select.Option>}
        {items.map((row) => <Select.Option key={row.id} value={row.id}>
          {row.content.title} · {row.branch_name} · {statuses[row.status] ?? row.status}
        {row.created_at && ' · '+formatDateTime(row.created_at)}
        </Select.Option>)}
      </Select>
    </div>}
    {selected && latestDelivery?.created_at && <EvaluationHistory
      key={task.id+':'+selected.branch_id+':pending'} task={task.id} branch={selected.branch_id}
      unboundAfter={latestDelivery.created_at}/>}
    {selected ? <DeliveryBody key={selected.id} selected={selected} task={task} restartAttempts={restartAttempts}
      onSelectBranch={onSelectBranch}
      onRefresh={() => { setVersion((revision) => revision + 1); onRefresh?.(); }}
      onChanged={(value) => { onChanged(value); setVersion((revision) => revision + 1); }} /> : !result.loading&&!result.error&&!selectedId&&!items.length?<EvaluationHistory key={effectiveBranch??task.main_branch_id} task={task.id} branch={effectiveBranch??task.viewed_branch_id??task.main_branch_id} empty/>:<div className="grid min-h-40 place-content-center rounded-xl border border-dashed border-line bg-canvas p-5 text-sm text-muted">
      {result.loading ? '正在读取成果…' : selectedId ? '无法找到这个研发成果。' : '等待阶段研发成果提交'}
    </div>}
  </div>;
}
