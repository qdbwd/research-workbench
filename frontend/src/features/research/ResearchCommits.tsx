import { isCompanionWindow } from '../../shared/companion/bridge';
import { useWorkspace } from '../../shared/state/workspace';
import { useRef, useState } from 'react';
import { ArrowLeftRight, ArrowUpRight, GitBranch, GitCommitHorizontal, LockKeyhole, RotateCcw } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { notifyConversationDirectory } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { useNavigate } from 'react-router-dom';
import { researchApi, type ResearchTask } from './api';
import { ResearchCommitAdoption } from './ResearchCommitAdoption';
import { ConversationChoice, ResearchConversationDialog, WriteBranchDialog } from './ResearchConversation';
import { ResearchZipLink } from './ResearchDocuments';
import { SnapshotContent, Dimensions, SplitDiff, buildDiffGroups, differenceCounts, dimensions, snapshotHash,
  type ResearchBranch, type ResearchCommit, type ResearchCommitEntry, type Snapshot, type Difference, type ComparisonRef } from './ResearchSnapshot';
import type { CommitAdoptionSource } from './mapApi';

export type { ResearchBranch, ResearchCommit } from './ResearchSnapshot';

type Preview = { preview_hash: string; snapshot: Snapshot; has_changes: boolean; auto_message: string; difference?: Difference };
type WorkingDiff = { base_commit_id: string | null; base_short_hash: string | null; has_changes: boolean; difference: Difference | null };
type Comparison = Difference & { common_commit_id: string | null; before: ComparisonRef; after: ComparisonRef };
const branchPath = (base: string, branch: string) => `${base}/branches/${encodeURIComponent(branch)}`;
const headRef = (branchId: string) => `head:${branchId}`;
const compact = 'button-compact text-xs';
const hashStyle = 'rounded-md border border-[#cde0d8] bg-[#eef5f2] px-1.5 py-px font-mono text-[11.5px] font-semibold text-brand';

export function VersionDialog({ base, taskTitle, fromCommit, canForkHistory = true, onClose, onSaved, onForked }: {
  base: string; taskTitle: string; canForkHistory?: boolean; fromCommit?: Pick<ResearchCommit, 'id' | 'message'>; onClose: () => void;
  onSaved?: (commit: ResearchCommit) => void; onForked?: (branch: ResearchBranch) => void;
}) {
  const [value, setValue] = useState('');
  const [conversationMode, setConversationMode] = useState<'clean' | 'fork_current'>('clean');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<{ identity: string; operationId: string } | null>(null);
  const preview = useResource<Preview>(fromCommit ? null : `${base}/commit-preview`, retry);
  const payload = fromCommit ? { source_commit_id: fromCommit.id, name: value.trim(), conversation_mode: conversationMode }
    : { preview_hash: preview.data?.preview_hash, message: value.trim() };
  const disabled = saving || (fromCommit ? !value.trim() : stale || preview.loading || Boolean(preview.error) || !preview.data?.has_changes);

  async function save() {
    if (disabled) return;
    const identity = JSON.stringify(payload);
    if (request.current?.identity !== identity) request.current = { identity, operationId: crypto.randomUUID() };
    const body = { ...payload, operation_id: request.current.operationId };
    setSaving(true);
    setError('');
    try {
      if (fromCommit) {
        const result = await send<ResearchBranch>(base, body);
        onForked?.(result);
      } else {
        const result = await send<ResearchCommit>(`${base}/commits`, body);
        onSaved?.(result);
      }
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && ['commit_conflict', 'nothing_to_commit'].includes(failure.code ?? '')) setStale(true);
    } finally {
      setSaving(false);
    }
  }

  return <Dialog title={fromCommit ? '从提交创建分支' : '提交当前变更（Commit）'} onClose={onClose} busy={saving} footer={<>
    <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>取消</Button>
    {(stale || preview.error) && <Button type="button" variant="secondary" onClick={() => {
      setError(''); setStale(false); setRetry((previous) => previous + 1);
    }}>重新预览</Button>}
    <Button type="button" disabled={disabled} onClick={() => void save()}>{fromCommit ? '创建分支' : '确认提交'}</Button>
  </>}>
    {!fromCommit && <p className="mt-0 text-[12.5px] text-control">将同时固定当前分支的<strong>简报、研究地图、实验回执与资料及成果</strong>，并自动同步最新 <code>HANDOFF.md</code> 受管区块，生成唯一短哈希。</p>}
    <label className="grid gap-2 text-[12.5px] font-semibold">
      {fromCommit ? '研发分支名称' : <span>提交说明（Commit Message）<span className="font-normal text-muted">（可选，留空自动生成变更摘要）</span></span>}
      <input aria-label={fromCommit ? '研发分支名称' : '提交说明'} value={value} onChange={(event) => setValue(event.target.value)}
        maxLength={fromCommit ? 100 : 1000} disabled={saving} placeholder={preview.data?.auto_message ? `自动摘要：${preview.data.auto_message}` : undefined} />
    </label>
    <ErrorBox message={error || preview.error} />
    {preview.loading && <Loading />}
    {preview.data && !preview.loading && !preview.error && (preview.data.has_changes ? <div className="mt-3 grid gap-2.5">
      <div className="rounded-[10px] border border-line bg-canvas p-3 text-xs text-control">
        <strong>本次待提交 4 维差异</strong>
        {preview.data.auto_message && <p className="my-1">{preview.data.auto_message}</p>}
        {preview.data.difference && <ul className="m-0 pl-4">
          {differenceCounts(preview.data.difference).map((count, index) => <li key={dimensions[index]}>{dimensions[index]} · {count ? `${count} 项变更` : '无变更'}</li>)}
        </ul>}
      </div>
      <SnapshotContent snapshot={preview.data.snapshot} preview taskTitle={taskTitle} />
    </div> : <p className="mb-0 text-sm text-brand">工作区干净，当前进展已全部提交。</p>)}
    {fromCommit && <div className="mt-3 grid gap-2.5" role="radiogroup" aria-label="新分支会话初始化方式">
      <p className="m-0 text-sm text-control">从「{fromCommit.message}」继承简报、研究地图和两份固定文档。</p>
        <ConversationChoice name="fork-conversation" title="新开干净会话" value="clean" checked={conversationMode === 'clean'}
          badge="默认" disabled={saving} onChange={() => setConversationMode('clean')}>自动加载固定文档和研究地图目录。</ConversationChoice>
        <ConversationChoice name="fork-conversation" title="分叉并继承当前会话历史" value="fork_current" checked={conversationMode === 'fork_current'}
          disabled={saving || !canForkHistory} onChange={() => setConversationMode('fork_current')}>
          {canForkHistory ? '复制源分支当前会话的可见消息，保留原分支的会话入口。' : '源分支暂无活跃会话。'}
        </ConversationChoice>
    </div>}
  </Dialog>;
}

function RestoreDialog({ task, branch, commit, onClose, onSaved }: {
  task: ResearchTask; branch: ResearchBranch; commit: ResearchCommit | null;
  onClose: () => void; onSaved: (task?: ResearchTask) => void;
}) {
  const [body] = useState(() => ({ operation_id: crypto.randomUUID(), expected_revision_id: branch.head.id,
    expected_control_version: task.control_version, commit_id: commit?.id ?? null }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  async function submit() {
    if (busy) return;
    if (stale) { onSaved(); return; }
    setBusy(true);
    setError('');
    try {
      onSaved(await send<ResearchTask>(`${branchPath(researchApi(task.id), branch.id)}/restore`, body));
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && ['control_conflict', 'revision_conflict', 'branch_conflict'].includes(failure.code ?? ''));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title={commit ? '恢复工作区到此提交' : '丢弃未提交改动'} onClose={onClose} busy={busy} footer={<>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
    <Button type="button" disabled={busy} variant={commit || stale ? 'primary' : 'danger'} onClick={() => void submit()}>
      {stale ? '刷新工作区' : commit ? '确认恢复' : '确认丢弃'}
    </Button>
  </>}>
    <p className="m-0 text-sm">将 <strong>{branch.name}</strong> 的工作区恢复到{commit ? `提交 ${snapshotHash(commit)}` : '分支的最新提交'}。恢复会追加一条修订，保留历史提交、实验回执与成果。</p>
    <ErrorBox message={error} />
  </Dialog>;
}

function Segments({ children, label }: { children: React.ReactNode; label: string }) {
  return <div role="group" aria-label={label} className="inline-flex flex-wrap gap-0.5 rounded-lg border border-line bg-canvas p-0.5">{children}</div>;
}

function Segment({ children, active, onClick, disabled }: { children: React.ReactNode; active: boolean; onClick: () => void; disabled?: boolean }) {
  return <button type="button" aria-pressed={active} onClick={onClick} disabled={disabled}
    className={`inline-flex items-center justify-center gap-1 rounded-md border px-2.5 py-1.5 text-[12px] font-medium transition-colors enabled:cursor-pointer disabled:opacity-50 ${active
      ? 'border-line bg-white font-semibold text-brand shadow-xs' : 'border-transparent text-control hover:text-ink'}`}>
    {children}
  </button>;
}

function CompareCommits({ base, branches, branch, initial, refresh, onAdopt }: {
  base: string; branches: ResearchBranch[]; branch: ResearchBranch; initial: string; refresh: string;
  onAdopt?: (source: CommitAdoptionSource) => void;
}) {
  const alternative = branches.find((item) => item.id !== branch.id) ?? branch;
  const [left, setLeft] = useState({ branchId: branch.id, version: initial || branch.latest_commit_id || headRef(branch.id) });
  const [right, setRight] = useState({ branchId: alternative.id,
    version: alternative.id === branch.id ? headRef(branch.id) : alternative.latest_commit_id || headRef(alternative.id) });
  const [onlyChanged, setOnlyChanged] = useState(true);
  const difference = useResource<Comparison>(`${base}/commit-comparison?${new URLSearchParams({ before: left.version, after: right.version })}`, refresh);
  const commits = branches.flatMap((item) => item.commits ?? []);
  const choices = branches.map((item) => {
    const fork = item.fork_source && commits.find((commit) => commit.id === item.fork_source?.commit_id);
    const entries = [
      { key: headRef(item.id), title: '当前工作区', hash: 'HEAD', accepted: false, ancestor: false, value: headRef(item.id) },
      ...(item.commits ?? []).map((commit) => ({ key: commit.id, title: commit.message, hash: snapshotHash(commit),
        accepted: Boolean(commit.accepted_delivery_ids?.length), ancestor: false, value: commit.id })),
      ...(fork ? [{ key: `fork:${item.id}`, hash: snapshotHash(fork), title: '分叉基线', accepted: false, ancestor: true, value: fork.id }] : []),
    ];
    return { branch: item, entries };
  });
  const common = commits.find(({ id }) => id === difference.data?.common_commit_id);
  const groups = difference.data ? buildDiffGroups(difference.data, difference.data.before, difference.data.after, onAdopt) : [];
  const changed = groups.flatMap(({ rows }) => rows).filter((row) => row.changed).length;
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);

  function versionLabel(selection: typeof left) {
    const choice = choices.find((entry) => entry.branch.id === selection.branchId);
    const version = choice?.entries.find((entry) => entry.value === selection.version);
    return choice && version ? choice.branch.name + ' · ' + version.hash : undefined;
  }

  function selector(label: string, selection: typeof left, onChange: (value: typeof left) => void) {
    const choice = choices.find((entry) => entry.branch.id === selection.branchId);
    const classes = 'min-w-0 w-full [&>button]:min-w-0 [&>button]:w-full [&>button]:rounded-[10px] [&>button]:text-[12.5px]';
    return <div className="grid min-w-0 gap-1.5">
      <span className="text-xs font-semibold text-muted">{label}（分支 / 提交）</span>
      <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
        <Select className={classes} aria-label={label.slice(0, 2) + '分支'} value={selection.branchId}
          onValueChange={(branchId) => {
            const item = branches.find((entry) => entry.id === branchId);
            onChange({ branchId, version: item?.latest_commit_id || headRef(branchId) });
          }}>
          {[false, true].flatMap((archived) => branches.filter((item) => Boolean(item.archived_at) === archived).map((item) =>
            <Select.Option key={item.id} value={item.id} group={archived ? '已归档分支 · 只读' : '活跃分支'}>{item.name}</Select.Option>))}
        </Select>
        <Select className={classes} aria-label={label.slice(0, 2) + '版本'} value={selection.version}
          onValueChange={(version) => onChange({ ...selection, version })}>
          {choice?.entries.map((entry) => <Select.Option key={entry.key} value={entry.value}>
            <strong>{entry.hash}</strong> · {entry.title}{entry.hash === 'HEAD' && <span className="sr-only"> · {choice.branch.name}</span>}
            {entry.accepted && <span className="ml-2 text-brand">✓ 已验收</span>}
          </Select.Option>)}
        </Select>
      </div>
    </div>;
  }

  return <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div><h2 className="m-0 text-[15px] font-semibold">全分支 · 全版本对称对比（Split Diff）</h2>
        <p className="my-1 text-xs text-muted">任意分支的所有提交与工作区 HEAD 均可两两对比（{branches.length + commits.length} 个版本）。</p></div>
      <Segments label="对比内容"><Segment active={onlyChanged} onClick={() => setOnlyChanged(true)}>仅看变更（{changed}）</Segment>
        <Segment active={!onlyChanged} onClick={() => setOnlyChanged(false)}>查看全部（{total}）</Segment></Segments>
    </header>
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] items-center gap-2.5 rounded-xl border border-line bg-canvas px-3.5 py-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
      {selector('左侧基准', left, setLeft)}
      <Button type="button" variant="secondary" compact className="justify-self-center" onClick={() => { setLeft(right); setRight(left); }}>
        <ArrowLeftRight size={14} aria-hidden="true" /> 互换
      </Button>
      {selector('右侧对照', right, setRight)}
    </div>
    <ErrorBox message={difference.error} />
    {difference.loading && <Loading />}
    {difference.data && <>
      <p className="m-0 flex flex-wrap items-center gap-2.5 text-xs text-muted">
        <span>共同起点 · {common ? <span className={hashStyle}>{snapshotHash(common)}</span> : '暂无'}</span>
        <span>差异汇总 · {groups.map(({ rows }, index) => `${['简报', '地图', '实验', '资料与成果'][index]} ${rows.filter(({ changed }) => changed).length} 项`).join(' · ')}</span>
      </p>
      <SplitDiff groups={groups} onlyChanges={onlyChanged} leftLabel={versionLabel(left)} rightLabel={versionLabel(right)} />
    </>}
  </div>;
}
function BranchLifecycleDialog({ action, task, branch, onClose, onChanged, onRefresh, onReturnToMain }: {
  onReturnToMain: () => void;
  action: 'archive' | 'unarchive' | 'restart' | 'delete'; task: ResearchTask; branch: ResearchBranch;
  onClose: () => void; onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const [version] = useState(task.control_version);
  const operation = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const removing = action === 'delete';
  const archive = action === 'archive';
  const unarchive = action === 'unarchive';
  const releasesWriter = (archive || removing) && (task.status === 'completed' || task.status === 'closed')
    && branch.id === task.write_branch_id && branch.id !== task.main_branch_id;
  const base = researchApi(task.id);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    operation.current ??= crypto.randomUUID();
    try {
      if (stale) {
        onChanged(await api<ResearchTask>(base));
      } else if (removing) {
        const receipt = await send<{ id: string; deleted: boolean; task_id: string }>(`${branchPath(base, branch.id)}/delete`, {
          operation_id: operation.current, expected_revision_id: branch.head.id,
        });
        if (!receipt.deleted || receipt.id !== branch.id || receipt.task_id !== task.id) throw new Error('删除回执与当前分支不一致，请刷新确认。');
        onReturnToMain();
        onClose();
        return;
      } else if (archive || unarchive) {
        await send(`${branchPath(base, branch.id)}/${archive ? 'archive' : 'unarchive'}`, {
          operation_id: operation.current, expected_revision_id: branch.head.id,
        });
        if (releasesWriter) {
          onReturnToMain();
          onClose();
          return;
        }
      } else {
        const updated = await send<ResearchTask>(`${branchPath(base, branch.id)}/restart`, {
          operation_id: operation.current, expected_control_version: version,
        });
        if (updated.home_conversation_id) notifyConversationDirectory({ conversationId: updated.home_conversation_id });
        onChanged(updated);
      }
      onRefresh();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && ['branch_conflict', 'control_conflict', 'branch_in_use'].includes(failure.code ?? '')) {
        setStale(true);
        if (failure.code === 'branch_in_use') onRefresh();
      }
    } finally {
      setBusy(false);
    }
  }

  const title = removing ? '删除分支？' : archive ? '归档研发分支' : unarchive ? '恢复已归档分支' : '从固定提交开始新一轮';
  const confirmLabel = stale ? '刷新后再确认' : removing ? '确认删除分支' : archive ? '确认归档' : unarchive ? '确认恢复为活跃分支' : '确认开始新一轮';

  return <Dialog title={title} onClose={onClose} busy={busy}
    footer={<>
      <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="button" disabled={busy} className={removing && !stale ? 'border-danger bg-danger text-white' : undefined} onClick={() => void submit()}>
        {confirmLabel}
      </Button>
    </>}>
    <p className="m-0 text-sm">
      {removing && '将永久删除分支 '}<strong>{branch.name}</strong>{removing
        ? ' 及其提交和修订记录。关联的聊天记录、材料与知识库文档会保留。含子分支或已验收成果的分支不可删除。'
        : archive
        ? ' 将变为只读。历史提交和资料仍可查看。'
        : unarchive
          ? ' 将恢复为活跃分支，可重新切换为写入分支；不会自动改变当前会话写入分支，也不会复活已结束的旧授权或实验。'
          : ' 将承接固定提交并成为后续消息的写入分支。重开后将为该分支新开干净会话继续推进（原会话保留只读历史）。'}
      {releasesWriter && '将自动把任务默认入口切回 main 分支。'}
    </p>
    <ErrorBox message={error} />
  </Dialog>;
}


export function ResearchCommits({ task, onChanged, onRefresh, onSelectBranch, onDeleted, startSave = false, initialBranch }: {
  task: ResearchTask; onChanged: (task: ResearchTask) => void; onRefresh?: () => void; onSelectBranch?: (branchId: string) => void;
  startSave?: boolean; initialBranch?: string; onDeleted?: (name: string) => void;
}) {
  const navigate = useNavigate();
  const base = researchApi(task.id);
  const [refresh, setRefresh] = useState(0);
  // 详情页按分支 key 重建。路由切换期间不可用旧 initialBranch 覆盖已选的 main。
  const [viewBranch, setViewBranch] = useState(initialBranch || task.viewed_branch_id || task.write_branch_id || task.main_branch_id);
  const [selected, setSelected] = useState('');
  const [mode, setMode] = useState<'work' | 'snapshot' | 'compare'>('work');
  const [action, setAction] = useState<'save' | 'fork' | null>(startSave ? 'save' : null);
  const [writeTarget, setWriteTarget] = useState<ResearchBranch | null>(null);
  const [lifecycle, setLifecycle] = useState<{ action: 'archive' | 'unarchive' | 'restart' | 'delete'; branch: ResearchBranch } | null>(null);
  const [adoption, setAdoption] = useState<CommitAdoptionSource | null>(null);
  const [restore, setRestore] = useState<{ branch: ResearchBranch; commit: ResearchCommit | null }>();
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [notice, setNotice] = useState('');
  const branch = branchPath(base, viewBranch);
  const workspaceVersion = useWorkspace().version;
  const changeKey = `${isCompanionWindow() ? workspaceVersion : 0}:${refresh}:${task.head.id}:${task.control_version}:${task.write_version ?? 1}`;
  const branches = useResource<{ items: ResearchBranch[] }>(`${base}/branches`, changeKey);
  const items = branches.data?.items ?? [];
  const viewed = items.find((item) => item.id === viewBranch);
  const history = useResource<{ items: ResearchCommitEntry[] }>(viewed && !viewed.commits ? `${branch}/commits` : null, changeKey);
  const entries = viewed?.commits ?? history.data?.items ?? [];
  const activeCommit = mode === 'snapshot' ? selected || entries[0]?.id : null;
  const fixed = useResource<ResearchCommit>(activeCommit ? `${branch}/commits/${encodeURIComponent(activeCommit)}` : null, changeKey);
  const working = useResource<WorkingDiff>(`${branch}/working-diff`, changeKey);
  const writingId = task.write_branch_id ?? task.main_branch_id;
  const isTerminalTask = task.status === 'completed' || task.status === 'closed';
  const canManageCurrentBranch = viewed && (viewed.id !== writingId || (isTerminalTask && viewed.id !== task.main_branch_id));
  const canReopen = isTerminalTask && viewed?.id !== writingId && Boolean(viewed?.fork_commit_id && viewed.head?.number === 1);
  const canBindConversation = viewed && !viewed.archived_at
    && (task.status === 'open' || (viewed.id === writingId && !['awaiting_acceptance', 'completed'].includes(task.status)) || canReopen);
  const difference = working.data?.difference;
  const counts = differenceCounts(difference);
  const total = counts.reduce((sum, value) => sum + value, 0);
  const dirty = working.data?.has_changes ?? (total > 0);
  const canSave = Boolean(viewed && !viewed.archived_at && task.status === 'open' && dirty && !working.loading && !working.error);
  const canRestore = Boolean(viewed && !viewed.archived_at && task.status === 'open' && !branches.loading);
  const baseLabel = working.data?.base_short_hash ? '#' + working.data.base_short_hash : '初始进展';
  const commitName = (id?: string | null) => {
    const commit = (items.flatMap((entry) => entry.commits ?? []).find((entry) => entry.id === id) ?? entries.find((entry) => entry.id === id));
    return commit ? snapshotHash(commit) : viewed?.fork_source?.commit_id === id && viewed?.fork_source ? `#${viewed.fork_source.short_hash}` : undefined;
  };

  function refreshView() { setRefresh((value) => value + 1); }
  function switchBranch(id: string) {
    setCreatingConversation(false);
    setViewBranch(id);
    setSelected('');
    setMode('work');
    setNotice('');
    onSelectBranch?.(id);
  }
  function restored(next?: ResearchTask) {
    const targetCommit = restore?.commit ?? null;
    setRestore(undefined);
    setMode('work');
    setSelected('');
    if (next) {
      onChanged(next);
      setNotice(
        targetCommit
          ? `已将旧提交 ${snapshotHash(targetCommit)} 的内容恢复到当前工作区；核对下方差异后可点击「提交当前变更」固定为新提交，或点击「丢弃未提交改动」撤销。`
          : '已丢弃未提交改动，工作区已回到最新提交。',
      );
    }
    refreshView();
  }

  return <div className="grid gap-3.5">
    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-white px-4 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" role="group" aria-label="查看分支">
        {!onSelectBranch && (
          <>
            <span className="text-muted">查看分支</span>
            <Select aria-label="选择查看分支" value={viewBranch} onValueChange={switchBranch} disabled={!items.length}
              className="min-w-0 w-[min(260px,100%)] [&>button]:w-full">
              {[false, true].flatMap((archived) => items.filter((item) => Boolean(item.archived_at) === archived).map((item) =>
                <Select.Option key={item.id} value={item.id} group={archived ? '已归档分支 · 只读' : '活跃分支'}>
                  {item.name}{item.id === writingId ? '（当前写入）' : ''}{archived ? ' · 只读' : ''}
                </Select.Option>))}
            </Select>
          </>
        )}
        {working.data && !working.error && !working.loading && <StatusPill tone={dirty ? 'warning' : 'success'}>
          {dirty ? (total ? `● 工作区有 ${total} 处未提交变更` : '● 工作区待首次提交') : '工作区干净'}
        </StatusPill>}
        {viewed && <ResearchZipLink task={task.id} branch={viewed.id}>{`导出 ${viewed.name} 工作区 (.zip)`}</ResearchZipLink>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Segments label="提交子视图">
          <Segment active={mode === 'work'} onClick={() => setMode('work')}>工作区变更</Segment>
          <Segment active={mode === 'snapshot'} disabled={!entries.length} onClick={() => setMode('snapshot')}>提交详情</Segment>
          <Segment active={mode === 'compare'} disabled={!viewed} onClick={() => setMode('compare')}>
            <ArrowLeftRight size={13} aria-hidden="true" /> 全分支 A/B 对比
          </Segment>
        </Segments>
      </div>
    </div>

    {viewed?.archived_at && <p className="m-0 flex items-start gap-2 rounded-xl border border-[#eed7ab] bg-[#fef8ec] px-4 py-2.5 text-xs text-[#80551d]">
      <LockKeyhole size={15} className="shrink-0" aria-hidden="true" />
      <span><strong>已归档分支（严格只读）</strong> · 可浏览历史提交、对比、分叉和导出 Markdown (.zip)。</span>
    </p>}
    {viewed && (canManageCurrentBranch || viewed.archived_at) && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-white px-4 py-2.5 text-xs">
      <span className="text-muted">当前正在浏览分支 <strong className="text-ink">{viewed.name}</strong>
        {task.home_conversation_id && `（默认主入口：${task.write_branch_name ?? 'main'}）`}</span>
      <div className="flex flex-wrap gap-2">
        {!viewed.archived_at && task.status === 'open' && <Button type="button" variant="secondary" className={compact}
          onClick={() => setWriteTarget(viewed)}>切换为此工作分支</Button>}
        {!viewed.archived_at && task.home_conversation_id && canReopen &&
          <Button type="button" variant="secondary" className={compact} onClick={() => setLifecycle({ action: 'restart', branch: viewed })}>在此分支开始新一轮</Button>}
        {!viewed.archived_at && Boolean(canManageCurrentBranch) &&
          <Button type="button" variant="secondary" className={compact} onClick={() => setLifecycle({ action: 'archive', branch: viewed })}>归档此分支</Button>}
        {viewed.archived_at &&
          <Button type="button" variant="secondary" className={compact} onClick={() => setLifecycle({ action: 'unarchive', branch: viewed })}>恢复为活跃分支</Button>}
        {viewed.id !== task.main_branch_id && Boolean(canManageCurrentBranch) &&
          <Button type="button" variant="secondary" className={compact + ' text-danger'}
            onClick={() => setLifecycle({ action: 'delete', branch: viewed })}>删除分支</Button>}
      </div>
    </div>}

    <ErrorBox message={branches.error || history.error || fixed.error || working.error} />
    {notice && <p className="m-0 rounded-xl bg-[#eef5f2] px-3.5 py-2 text-xs text-brand" role="status">{notice}</p>}

    <div className="grid min-w-0 items-start gap-3.5 min-[901px]:grid-cols-[minmax(250px,310px)_minmax(0,1fr)]">
      <aside className="scrollbar-subtle min-w-0 rounded-2xl border border-line bg-white p-3.5 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto" aria-label="提交历史">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="m-0 min-w-0 text-[13.5px] font-semibold [overflow-wrap:anywhere]">提交历史 · {viewed?.name ?? task.viewed_branch_name ?? task.write_branch_name ?? 'main'}（{entries.length}）</h2>
          {canBindConversation && <Button type="button" variant="secondary" className={compact}
            onClick={() => setCreatingConversation(true)}>为此分支新开会话 <ArrowUpRight size={13} aria-hidden="true" /></Button>}
        </div>
        <p className="mt-0 mb-2.5 text-[11.5px] text-muted">{viewed?.fork_source
          ? <>分叉自 {viewed.fork_source.branch_name} <span className={hashStyle}>#{viewed.fork_source.short_hash}</span></>
          : '初始工作线 · 提交固定简报、地图、实验与成果，并自动同步 HANDOFF.md。'}</p>
        {(branches.loading || history.loading) && !entries.length && <Loading />}
        {!branches.loading && !history.loading && !entries.length && <p className="m-0 rounded-xl border border-dashed border-line bg-canvas px-3 py-4 text-center text-xs text-muted">此分支还没有正式提交。</p>}
        <div className="grid gap-2">
          {entries.map((item) => {
            const active = activeCommit === item.id;
            const parent = commitName(item.parent_commit_id);
            return <button key={item.id} type="button" aria-pressed={active} onClick={() => { setSelected(item.id); setMode('snapshot'); }}
              className={`grid min-w-0 cursor-pointer gap-1 rounded-xl border px-3 py-[11px] text-left transition-colors ${active
                ? 'border-brand bg-[#eef5f2]' : 'border-line bg-white hover:border-[#cbd5e1] hover:bg-canvas'}`}>
              <span className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className={hashStyle}>{snapshotHash(item)}</span>
                {Boolean(item.accepted_delivery_ids?.length || item.accepted_deliveries?.length) && <StatusPill tone="success">✓ 已验收</StatusPill>}
              </span>
              <span className="text-[13px] font-semibold text-ink [overflow-wrap:anywhere]">{item.message}</span>
              <span className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })}</time>
                {parent && <span>· 父 {parent}</span>}
              </span>
            </button>;
          })}
        </div>
      </aside>

      <section className="scrollbar-subtle min-w-0 rounded-2xl border border-line bg-white p-3.5 md:p-4 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto">
        {mode === 'compare' && viewed && <CompareCommits key={viewed.id} base={base} branches={items} branch={viewed} initial={selected}
          refresh={changeKey} onAdopt={task.status === 'open' ? setAdoption : undefined} />}
        {mode === 'snapshot' && <>
          {fixed.loading && <Loading />}
          {fixed.data && <div className="grid gap-3">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={hashStyle}>{snapshotHash(fixed.data)}</span>
                  {Boolean(fixed.data.accepted_delivery_ids?.length || fixed.data.accepted_deliveries?.length) && <StatusPill tone="success">✓ 已验收里程碑</StatusPill>}
                </div>
                <h2 className="mb-0.5 mt-1.5 text-[15px] font-semibold [overflow-wrap:anywhere]">{fixed.data.message}</h2>
                <span className="text-xs text-muted">{new Date(fixed.data.created_at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })}
                  {commitName(fixed.data.parent_commit_id) && ` · 父提交 ${commitName(fixed.data.parent_commit_id)}`} · 提交详情 · 只读</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <ResearchZipLink task={task.id} branch={viewBranch} commit={fixed.data.id}>导出此提交 (.zip)</ResearchZipLink>
                {viewed && canRestore && <Button type="button" variant="secondary" className={compact}
                  onClick={() => setRestore({ branch: viewed, commit: fixed.data })}><RotateCcw size={13} aria-hidden="true" /> 恢复工作区到此提交</Button>}
                <Button type="button" variant="secondary" className={`${compact} border-[#cde0d8] bg-[#eef5f2] text-brand`} onClick={() => setAction('fork')}>
                  <GitBranch size={13} aria-hidden="true" /> 从此提交创建分支
                </Button>
              </div>
            </div>
            <SnapshotContent key={fixed.data.id} snapshot={fixed.data.snapshot} taskTitle={task.title}
              acceptedIds={fixed.data.accepted_delivery_ids ?? fixed.data.accepted_deliveries?.map(({ id }) => id)}
              onAdopt={task.status === 'open' ? (node) => setAdoption({ node, commitId: fixed.data!.id, revisionId: fixed.data!.snapshot.map.revision_id }) : undefined} />
          </div>}
        </>}
        {mode === 'work' && <>
          {working.loading && <Loading />}
          {working.data && !working.loading && !working.error && <div className="grid gap-3">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div>
                <h2 className="m-0 text-[15px] font-semibold">当前工作区相对 <span className={hashStyle}>{baseLabel}</span> 的未提交变更</h2>
                <p className="mb-0 mt-1 text-xs text-muted">提交将固定 4 维状态并自动同步最新 HANDOFF.md 受管区块。</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {dirty && viewed && canRestore && total > 0 && (viewed.latest_commit_id || viewed.fork_commit_id) && <Button type="button" variant="danger" className={compact}
                  onClick={() => setRestore({ branch: viewed, commit: null })}><RotateCcw size={13} aria-hidden="true" /> 丢弃未提交改动</Button>}
                <Button type="button" className={compact} disabled={!canSave} onClick={() => setAction('save')}>
                  <GitCommitHorizontal size={14} aria-hidden="true" /> 提交当前变更
                </Button>
              </div>
            </div>
            {dirty ? <>
              <Dimensions values={counts.map((count) => count ? `${count} 项变更` : '无变更')} changed={counts.map(Boolean)} />
              {difference && total > 0 ? <SplitDiff groups={buildDiffGroups(difference)} onlyChanges leftLabel={`基线 ${baseLabel}`} rightLabel="当前工作区 HEAD" />
                : <p className="m-0 rounded-xl border border-dashed border-line p-4 text-sm text-muted">首次提交可固定当前工作区的完整研发状态。</p>}
            </> : <div className="rounded-xl border border-dashed border-line p-8 text-center text-sm text-muted">
              <strong className="mb-1 block text-brand">✓ 工作区干净</strong>
              当前简报、地图、实验与成果均与最新提交 <span className={hashStyle}>{baseLabel}</span> 一致。
            </div>}
          </div>}
        </>}
      </section>
    </div>

    {action && <VersionDialog taskTitle={task.title} base={action === 'fork' ? `${base}/branches` : branch}
      fromCommit={action === 'fork' ? fixed.data ?? undefined : undefined} onClose={() => setAction(null)}
      onSaved={(commit) => { setAction(null); setSelected(commit.id); setMode('snapshot'); refreshView(); onRefresh?.(); }}
      canForkHistory={Boolean(viewed?.active_conversation)}
      onForked={(created) => {
        setAction(null);
        if (created.conversation) {
          onRefresh?.();
          notifyConversationDirectory({ conversationId: created.conversation.id });
          navigate('/chat/' + encodeURIComponent(created.conversation.id));
        } else { switchBranch(created.id); refreshView(); onRefresh?.(); }
      }} />}
    {writeTarget && <WriteBranchDialog task={task} branch={writeTarget} onClose={() => setWriteTarget(null)} onChanged={onChanged} onRefresh={onRefresh} />}
    {lifecycle && <BranchLifecycleDialog task={task} {...lifecycle} onChanged={onChanged}
      onReturnToMain={() => {
        switchBranch(task.main_branch_id);
        notifyConversationDirectory();
        if (lifecycle.action === 'delete') onDeleted?.(lifecycle.branch.name);
        // 详情页切换 URL 后自动重新读取任务与分支，不能刷新已删除的旧地址。
        onRefresh?.();
        if (!onSelectBranch) {
          refreshView();
          setNotice((lifecycle.action === 'delete' ? '已删除分支「' : '已归档分支「') + lifecycle.branch.name + '」。');
        }
      }}
      onRefresh={() => { refreshView(); onRefresh?.(); }} onClose={() => setLifecycle(null)} />}
    {restore && <RestoreDialog task={task} {...restore} onClose={() => setRestore(undefined)} onSaved={restored} />}
    {creatingConversation && canBindConversation && <ResearchConversationDialog task={task}
      branchId={task.status === 'open' || canReopen ? viewed.id : undefined} branchName={viewed.name}
      onClose={() => setCreatingConversation(false)} onChanged={onChanged} onConflict={onRefresh} />}
    {adoption && <ResearchCommitAdoption task={task} source={adoption} onClose={() => setAdoption(null)} onSaved={(next, target) => {
      setAdoption(null); setNotice(`已写入「${target}」的当前进展。`); refreshView(); onChanged(next);
    }} />}
  </div>;
}
