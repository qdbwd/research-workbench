import { Select } from '../../shared/ui/Select';
import { useRef, useState } from 'react';
import { GitBranch, GitCommitHorizontal, GitCompareArrows } from 'lucide-react';
import { Link } from 'react-router-dom';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { DetailDialog, WorkbenchPanel } from '../../shared/ui/Workbench';
import { researchApi, type ResearchRevision, type ResearchTask } from './api';
import { ResearchCommitAdoption } from './ResearchCommitAdoption';
import { ResearchCommitMap, type CommitNodeActions } from './ResearchCommitMap';
import type { CommitAdoptionSource, MapComparison, ResearchMap } from './mapApi';

type Branch = {
  id: string; name: string; head: ResearchRevision; latest_commit_id: string | null;
  fork_commit_id: string | null; archived_at: string | null;
};
type CommitEntry = { id: string; branch_id: string; number: number; message: string; created_at: string };
type Snapshot = {
  revision: ResearchRevision;
  map: ResearchMap;
  material_refs: { source_id: string; source_version_id: string; title: string }[];
  knowledge_refs: { knowledge_version_id: string; title: string; version: number }[];
  experiments: { id: string; status: string; specification: { question: string; script?: string | null }; receipt?: unknown }[];
  deliveries: { id: string; status: string; content: { title: string; diagnosis: string; recommendations: string; limitations?: string } }[];
};
type Commit = CommitEntry & { snapshot: Snapshot };
type Preview = { preview_hash: string; snapshot: Snapshot };
type Difference = {
  map: MapComparison;
  brief_changed: boolean;
  assets: { kind: string; id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null }[];
};

const branchPath = (base: string, branch: string) => `${base}/branches/${encodeURIComponent(branch)}`;
const statusNames: Record<string, string> = {
  awaiting_approval: '待批准', approved: '已批准', dispatched: '已派发', running: '运行中',
  cancel_requested: '待取消', completed: '已完成', cancelled: '已取消', failed: '失败',
  timed_out: '超时', unknown: '待核对', stale: '已过时', finalizing: '收尾中', blocked: '已阻塞',
  submitted: '待验收', accepted: '已验收', changes_requested: '待修改', superseded: '已替换',
};

function FixedAssets({ snapshot, preview = false }: { snapshot: Snapshot; preview?: boolean }) {
  return <div className="grid gap-3 text-sm">
    <p className="m-0 font-medium">{snapshot.revision.state.brief.goal}</p>
    {!!snapshot.material_refs.length && <ul className="m-0 grid gap-1 pl-5" aria-label="固定资料">
      {snapshot.material_refs.map((item) => <li key={item.source_version_id}>{preview ? item.title :
        <Link to={`/sources/${item.source_id}?version=${item.source_version_id}`} target="_blank" rel="noreferrer">{item.title}</Link>}</li>)}
    </ul>}
    {!!snapshot.knowledge_refs.length && <ul className="m-0 grid gap-1 pl-5" aria-label="固定知识版本">
      {snapshot.knowledge_refs.map((item) => <li key={item.knowledge_version_id}>{item.title} · V{item.version}</li>)}
    </ul>}
    {snapshot.experiments.map((item) => {
      const title = `${item.specification.question} · ${statusNames[item.status] ?? item.status}`;
      return preview ? <p key={item.id} className="m-0">{title}</p> : <DetailDialog key={item.id} title={title}>
        {item.specification.script ? <section>
          <h3 className="text-sm font-semibold">固定实验脚本</h3>
          <pre className="max-h-64 overflow-auto text-xs">{item.specification.script}</pre>
        </section> : <p className="text-control">此记录暂无可查看的脚本正文。</p>}
        {Boolean(item.receipt) && <section>
          <h3 className="text-sm font-semibold">实验回执</h3>
          <pre className="max-h-64 overflow-auto text-xs">{JSON.stringify(item.receipt, null, 2)}</pre>
        </section>}
      </DetailDialog>;
    })}
    {snapshot.deliveries.map((item) => {
      const title = `${item.content.title} · ${statusNames[item.status] ?? item.status}`;
      return preview ? <p key={item.id} className="m-0">{title}</p> : <DetailDialog key={item.id} title={title}>
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {[item.content.diagnosis, item.content.recommendations, item.content.limitations].filter(Boolean).join('\n\n')}
        </div>
      </DetailDialog>;
    })}
  </div>;
}

function VersionDialog({ base, taskTitle, fromCommit, onClose, onSaved, onForked }: {
  base: string; taskTitle: string; fromCommit?: Commit; onClose: () => void;
  onSaved: (commit: Commit) => void; onForked: (branch: Branch) => void;
}) {
  const [value, setValue] = useState('');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<{ identity: string; operationId: string } | null>(null);
  const preview = useResource<Preview>(fromCommit ? null : `${base}/commit-preview`, retry);
  const payload = fromCommit ? { source_commit_id: fromCommit.id, name: value.trim() }
    : { preview_hash: preview.data?.preview_hash, message: value.trim() };

  async function save() {
    if (saving || !value.trim() || (!fromCommit && (preview.loading || !preview.data || stale))) return;
    const identity = JSON.stringify(payload);
    if (request.current?.identity !== identity) request.current = { identity, operationId: crypto.randomUUID() };
    const body = { ...payload, operation_id: request.current.operationId };
    setSaving(true);
    setError('');
    try {
      if (fromCommit) onForked(await send<Branch>(base, body));
      else onSaved(await send<Commit>(`${base}/commits`, body));
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.code === 'commit_conflict') setStale(true);
    } finally {
      setSaving(false);
    }
  }

  return <Dialog title={fromCommit ? '从提交创建分支' : '预览研发提交'} onClose={onClose} busy={saving} footer={<>
    {(stale || preview.error) && <Button type="button" className="button-secondary" onClick={() => {
      setError(''); setStale(false); setRetry((previous) => previous + 1);
    }}>重新预览</Button>}
    <Button type="button" disabled={saving || !value.trim() || (!fromCommit && (stale || preview.loading || Boolean(preview.error) || !preview.data))}
      onClick={() => void save()}>{fromCommit ? '创建分支' : '确认提交'}</Button>
  </>}>
    <label className="grid gap-2 text-sm">{fromCommit ? '研发分支名称' : '提交说明'}
      <input value={value} onChange={(event) => setValue(event.target.value)} maxLength={fromCommit ? 100 : 1000} disabled={saving} />
    </label>
    <ErrorBox message={error || preview.error} />
    {preview.loading && <Loading />}
    {preview.data && !preview.loading && !preview.error && <div className="mt-4 grid gap-4 border-t border-line pt-4">
      <FixedAssets snapshot={preview.data.snapshot} preview />
      {!!preview.data.snapshot.map.nodes.length && <ResearchCommitMap map={preview.data.snapshot.map} taskTitle={taskTitle} />}
    </div>}
    {fromCommit && <p className="mb-0 text-sm text-control">以「{fromCommit.message}」的固定进展建立独立分支。</p>}
  </Dialog>;
}

function DiffView({ difference, taskTitle, nodeActions }: {
  difference: Difference; taskTitle: string; nodeActions?: CommitNodeActions;
}) {
  const labels: Record<string, string> = { material_refs: '资料', knowledge_refs: '知识', experiments: '实验', deliveries: '成果' };
  return <div className="grid gap-4">
    {!difference.brief_changed && !difference.assets.length && !difference.map.changes.length &&
      <p className="m-0 text-sm text-control">没有差异。</p>}
    {difference.brief_changed && <p className="m-0 text-sm text-control">研发简报已变更。</p>}
    {!!difference.assets.length && <ul className="m-0 grid gap-1 pl-5 text-sm" aria-label="资产变更">
      {difference.assets.map((change) => {
        const entry = change.after ?? change.before;
        const content = entry?.content as { title?: string } | undefined;
        const spec = entry?.specification as { question?: string } | undefined;
        return <li key={`${change.kind}:${change.id}`}>
          {change.before == null ? '新增' : change.after == null ? '移除' : '变更'}{labels[change.kind]} · {String(entry?.title ?? content?.title ?? spec?.question ?? change.id)}
        </li>;
      })}
    </ul>}
    <ResearchCommitMap map={difference.map.after} difference={difference.map} taskTitle={taskTitle} nodeActions={nodeActions} />
  </div>;
}

function CompareCommits({ base, branches, branch, taskTitle, onAdopt }: {
  base: string; branches: Branch[]; branch: Branch; taskTitle: string;
  onAdopt?: (source: CommitAdoptionSource) => void;
}) {
  const [rightBranch, setRightBranch] = useState(branches.find((item) => item.id !== branch.id)?.id ?? branch.id);
  const [leftId, setLeftId] = useState(branch.latest_commit_id ?? '');
  const [rightId, setRightId] = useState(branches.find((item) => item.id === rightBranch)?.latest_commit_id ?? '');
  const left = useResource<{ items: CommitEntry[] }>(`${branchPath(base, branch.id)}/commits`);
  const right = useResource<{ items: CommitEntry[] }>(`${branchPath(base, rightBranch)}/commits`);
  const diff = useResource<Difference & { common_commit_id: string | null }>(leftId && rightId
    ? `${base}/commit-comparison?before=${encodeURIComponent(leftId)}&after=${encodeURIComponent(rightId)}` : null);
  return <div className="grid gap-4">
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="grid gap-1 text-sm">基线提交<Select value={leftId} onValueChange={(nextValue) => setLeftId(nextValue)}>
        <Select.Option value="">选择提交</Select.Option>{left.data?.items?.map((item) => <Select.Option key={item.id} value={item.id}>{item.message}</Select.Option>)}
      </Select></label>
      <label className="grid gap-1 text-sm">对照分支<Select value={rightBranch} onValueChange={(nextValue) => {
        setRightBranch(nextValue);
        setRightId(branches.find((item) => item.id === nextValue)?.latest_commit_id ?? '');
      }}>{branches.map((item) => <Select.Option key={item.id} value={item.id}>{item.name}</Select.Option>)}</Select></label>
      <label className="grid gap-1 text-sm">对照提交<Select value={rightId} onValueChange={(nextValue) => setRightId(nextValue)}>
        <Select.Option value="">选择提交</Select.Option>{right.data?.items?.map((item) => <Select.Option key={item.id} value={item.id}>{item.message}</Select.Option>)}
      </Select></label>
    </div>
    <ErrorBox message={left.error || right.error || diff.error} />
    {(left.loading || right.loading || diff.loading) && <Loading />}
    {diff.data && <>
      <p className="m-0 text-sm text-control">共同起点 · {diff.data.common_commit_id ?? '暂无'}</p>
      <DiffView difference={diff.data} taskTitle={taskTitle} nodeActions={onAdopt ? (before, after) => (
        <div className="flex flex-wrap gap-2">
          {before && <Button type="button" className="button-secondary text-xs" onClick={() =>
            onAdopt({ node: before, commitId: leftId, revisionId: diff.data!.map.before.revision_id })}>采纳基线节点</Button>}
          {after && <Button type="button" className="button-secondary text-xs" onClick={() =>
            onAdopt({ node: after, commitId: rightId, revisionId: diff.data!.map.after.revision_id })}>采纳对照节点</Button>}
        </div>
      ) : undefined} />
    </>}
  </div>;
}

function WriteBranchDialog({ task, branch, onClose, onChanged }: {
  task: ResearchTask; branch: Branch; onClose: () => void; onChanged: (task: ResearchTask) => void;
}) {
  const operation = useRef<string | null>(null);
  const [expectedWrite] = useState(task.write_version ?? 1);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const base = researchApi(task.id);

  async function confirm() {
    operation.current ??= crypto.randomUUID();
    setBusy(true);
    setError('');
    try {
      const next = await send<ResearchTask>(base + '/write-branch', {
        operation_id: operation.current, branch_id: branch.id, expected_write_version: expectedWrite,
      });
      onChanged(next);
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && failure.code === 'write_branch_conflict');
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    try {
      onChanged(await api<ResearchTask>(base));
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="切换后续消息的写入分支" onClose={onClose} busy={busy}
    footer={stale
      ? <Button type="button" className="button-secondary" disabled={busy} onClick={() => void reload()}>刷新分支</Button>
      : <Button type="button" disabled={busy} onClick={() => void confirm()}>确认切换</Button>}>
    <p className="m-0 text-sm">后续消息将写入 <strong>{branch.name}</strong>。已提交的运行继续使用各自绑定的分支。</p>
    <ErrorBox message={error} />
  </Dialog>;
}

function BranchLifecycleDialog({ action, task, branch, onClose, onChanged, onRefresh }: {
  action: 'archive' | 'unarchive' | 'restart'; task: ResearchTask; branch: Branch;
  onClose: () => void; onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const [version] = useState(task.control_version);
  const operation = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const archive = action === 'archive';
  const unarchive = action === 'unarchive';
  const base = researchApi(task.id);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    operation.current ??= crypto.randomUUID();
    try {
      if (stale) {
        onChanged(await api<ResearchTask>(base));
      } else if (archive || unarchive) {
        await send(`${branchPath(base, branch.id)}/${archive ? 'archive' : 'unarchive'}`, {
          operation_id: operation.current, expected_revision_id: branch.head.id,
        });
      } else {
        onChanged(await send<ResearchTask>(`${branchPath(base, branch.id)}/restart`, {
          operation_id: operation.current, expected_control_version: version,
        }));
      }
      onRefresh();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && ['branch_conflict', 'control_conflict'].includes(failure.code ?? '')) setStale(true);
    } finally {
      setBusy(false);
    }
  }

  const title = archive ? '归档研发分支' : unarchive ? '恢复已归档分支' : '从固定提交开始新一轮';
  const confirmLabel = stale ? '刷新后再确认' : archive ? '确认归档' : unarchive ? '确认恢复为活跃分支' : '确认开始新一轮';

  return <Dialog title={title} onClose={onClose} busy={busy}
    footer={<Button type="button" disabled={busy} onClick={() => void submit()}>
      {confirmLabel}
    </Button>}>
    <p className="m-0 text-sm">
      <strong>{branch.name}</strong>{archive
        ? ' 将变为只读。历史提交和资料仍可查看。'
        : unarchive
          ? ' 将恢复为活跃分支，可重新切换为写入分支；不会自动改变当前会话写入分支，也不会复活已结束的旧授权或实验。'
          : ' 将承接固定提交并成为后续消息的写入分支。继续在原会话发送新消息即可开始工作。'}
    </p>
    <ErrorBox message={error} />
  </Dialog>;
}

export function ResearchCommits({ task, onChanged, startSave = false }: {
  task: ResearchTask; onChanged: (task: ResearchTask) => void; startSave?: boolean;
}) {
  const base = researchApi(task.id);
  const [refresh, setRefresh] = useState(0);
  const [viewBranch, setViewBranch] = useState(task.write_branch_id ?? task.main_branch_id);
  const [selected, setSelected] = useState('');
  const [action, setAction] = useState<'save' | 'fork' | null>(startSave ? 'save' : null);
  const [writeTarget, setWriteTarget] = useState<Branch | null>(null);
  const [lifecycle, setLifecycle] = useState<{ action: 'archive' | 'unarchive' | 'restart'; branch: Branch } | null>(null);
  const [adoption, setAdoption] = useState<CommitAdoptionSource | null>(null);
  const [notice, setNotice] = useState('');
  const [comparing, setComparing] = useState(false);
  const branch = branchPath(base, viewBranch);
  const branches = useResource<{ items: Branch[] }>(`${base}/branches`, refresh);
  const history = useResource<{ items: CommitEntry[] }>(`${branch}/commits`, refresh);
  const fixed = useResource<Commit>(selected ? `${branch}/commits/${encodeURIComponent(selected)}` : null);
  const working = useResource<{ base_commit_number?: number | null; difference: Difference | null }>(!selected && !comparing ? `${branch}/working-diff` : null, refresh);
  const items = branches.data?.items ?? [];
  const viewed = items.find((item) => item.id === viewBranch);
  const writingId = task.write_branch_id ?? task.main_branch_id;
  const ended = task.status === 'closed' || task.status === 'completed';
  function switchBranch(id: string) {
    setViewBranch(id);
    setSelected('');
    setComparing(false);
  }
  return (
    <div className="grid gap-4">
      {/* 顶部圆润分支切换与提交工具条 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-canvas px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="text-muted">查看分支：</span>
          {items.length ? (
            items.map((item) => {
              const active = item.id === viewBranch;
              const isWriting = item.id === writingId;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchBranch(item.id)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'border-[#cde0d8] bg-[#eef5f2] text-brand'
                      : 'border-line bg-white text-control hover:bg-white/80 hover:text-ink'
                  }`}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>{item.name}</span>
                  {isWriting && (
                    <span className="rounded-full bg-white/80 px-1.5 py-0.2 text-[10px] text-brand">
                      {ended ? '原写入' : '写入中'}
                    </span>
                  )}
                  {item.archived_at && <span className="text-[10px] text-muted">已归档</span>}
                </button>
              );
            })
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#cde0d8] bg-[#eef5f2] px-3 py-1 font-medium text-brand">
              <GitBranch size={12} aria-hidden="true" />
              {task.write_branch_name ?? 'main'}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className="button-secondary rounded-full text-xs"
            aria-pressed={comparing}
            disabled={!viewed?.latest_commit_id}
            onClick={() => {
              setComparing(!comparing);
              setSelected('');
            }}
          >
            <GitCompareArrows size={14} aria-hidden="true" />
            {comparing ? '返回提交视图' : '分支 A/B 对比'}
          </Button>
          <Button
            type="button"
            className="rounded-full text-xs"
            disabled={!viewed || Boolean(viewed.archived_at) || Boolean(selected) || comparing}
            onClick={() => setAction('save')}
          >
            <GitCommitHorizontal size={14} aria-hidden="true" /> 预览并正式提交
          </Button>
        </div>
      </div>

      {/* 次级分支控制条（当查看非写入分支或归档分支时显示） */}
      {viewed && (viewed.id !== writingId || viewed.archived_at) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-white px-4 py-2.5 text-xs">
          <span className="text-muted">
            当前正在浏览分支 <strong className="text-ink">{viewed.name}</strong>
            {task.home_conversation_id
              ? `（会话当前写入：${task.write_branch_name ?? 'main'}）`
              : ''}
          </span>
          <div className="flex flex-wrap gap-2">
            {!viewed.archived_at && task.home_conversation_id && task.status === 'open' && (
              <Button
                type="button"
                className="button-secondary rounded-full text-xs"
                onClick={() => setWriteTarget(viewed)}
              >
                将后续消息写入此分支
              </Button>
            )}
            {!viewed.archived_at &&
              task.home_conversation_id &&
              ended &&
              viewed.fork_commit_id &&
              viewed.head.number === 1 && (
                <Button
                  type="button"
                  className="button-secondary rounded-full text-xs"
                  onClick={() => setLifecycle({ action: 'restart', branch: viewed })}
                >
                  在此分支开始新一轮
                </Button>
              )}
            {!viewed.archived_at && viewed.id !== writingId && (
              <Button
                type="button"
                className="button-secondary rounded-full text-xs"
                onClick={() => setLifecycle({ action: 'archive', branch: viewed })}
              >
                归档此分支
              </Button>
            )}
            {viewed.archived_at && (
              <Button
                type="button"
                className="button-secondary rounded-full text-xs"
                onClick={() => setLifecycle({ action: 'unarchive', branch: viewed })}
              >
                恢复为活跃分支
              </Button>
            )}
          </div>
        </div>
      )}

      <ErrorBox message={branches.error || history.error || fixed.error || working.error} />
      {notice && (
        <p className="m-0 rounded-xl bg-[#eef5f2] px-3.5 py-2 text-xs text-brand" role="status">
          {notice}
        </p>
      )}

      {comparing && viewed ? (
        <WorkbenchPanel title="分支 A/B 对比">
          <CompareCommits
            key={viewBranch}
            base={base}
            branch={viewed}
            branches={items}
            taskTitle={task.title}
            onAdopt={task.status === 'open' ? setAdoption : undefined}
          />
        </WorkbenchPanel>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(17rem,0.85fr)_minmax(0,1.65fr)]">
          {/* 左列：正式提交时间线 */}
          <WorkbenchPanel
            title={`正式提交记录${history.data?.items?.length ? `（${history.data.items.length}）` : ''}`}
            description={`分支 ${viewed?.name ?? task.write_branch_name ?? 'main'}`}
          >
            {(branches.loading || history.loading) && !history.data && <Loading />}
            {!history.loading && !history.error && !history.data?.items?.length && (
              <div className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-6 text-center text-xs text-muted">
                此分支还没有正式提交。完成阶段调研后点右上角「预览并正式提交」即可冻结里程碑快照。
              </div>
            )}
            {Boolean(history.data?.items?.length) && (
              <div className="grid gap-2">
                {history.data!.items.map((item, idx) => {
                  const isSel = selected === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={isSel}
                      onClick={() => {
                        setSelected(item.id);
                        setComparing(false);
                      }}
                      className={`grid w-full cursor-pointer gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                        isSel
                          ? 'border-brand bg-[#eef5f2]'
                          : 'border-line bg-white hover:border-[#c5d6cf] hover:bg-canvas/50'
                      }`}
                    >
                      <span className="flex items-center justify-between gap-2 text-[11px]">
                        <strong className="text-brand">
                          C{item.number}
                          {item.message.startsWith('验收里程碑：') ? ' · 验收里程碑' : idx === 0 ? ' · 最新提交' : ''}
                        </strong>
                        <time dateTime={item.created_at} className="text-muted">
                          {new Date(item.created_at).toLocaleDateString('zh-CN')}
                        </time>
                      </span>
                      <span className="text-sm font-medium text-ink [overflow-wrap:anywhere]">
                        {item.message}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </WorkbenchPanel>

          {/* 右列：提交快照详情 或 当前进展差异 */}
          <div className="grid gap-4">
            {(fixed.loading || working.loading) && <Loading />}
            {fixed.data ? (
              <>
                <section className="rounded-2xl border border-line bg-white p-5">
                  <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <span className="text-xs font-semibold text-brand">
                        固定提交 #{fixed.data.number} · {viewed?.name ?? task.write_branch_name ?? 'main'}
                      </span>
                      <h3 className="mt-0.5 mb-0 text-base font-semibold text-ink [overflow-wrap:anywhere]">
                        {fixed.data.message}
                      </h3>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        className="button-secondary rounded-full text-xs"
                        onClick={() => setSelected('')}
                      >
                        返回当前进展
                      </Button>
                      <Button
                        type="button"
                        className="button-secondary rounded-full text-xs"
                        onClick={() => setAction('fork')}
                      >
                        <GitBranch size={14} aria-hidden="true" /> 从此提交创建分支
                      </Button>
                    </div>
                  </div>

                  <div className="mb-4 grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
                    <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3 py-2.5">
                      <div className="text-[11px] text-muted">固定地图议题</div>
                      <div className="mt-0.5 text-sm font-semibold text-ink">
                        {fixed.data.snapshot.map.nodes.length} 个议题
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3 py-2.5">
                      <div className="text-[11px] text-muted">固定资料与知识</div>
                      <div className="mt-0.5 text-sm font-semibold text-ink">
                        {fixed.data.snapshot.material_refs.length} 份材料 ·{' '}
                        {fixed.data.snapshot.knowledge_refs.length} 篇知识
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3 py-2.5">
                      <div className="text-[11px] text-muted">附带实验 / 成果</div>
                      <div className="mt-0.5 text-sm font-semibold text-ink">
                        {fixed.data.snapshot.experiments.length} 实验 ·{' '}
                        {fixed.data.snapshot.deliveries.length} 成果
                      </div>
                    </div>
                  </div>

                  <FixedAssets snapshot={fixed.data.snapshot} />
                </section>

                <ResearchCommitMap
                  key={fixed.data.id}
                  map={fixed.data.snapshot.map}
                  taskTitle={task.title}
                  nodeActions={
                    task.status === 'open'
                      ? (_, node) =>
                          node && (
                            <div>
                              <Button
                                type="button"
                                className="button-secondary rounded-full text-xs"
                                onClick={() =>
                                  setAdoption({
                                    node,
                                    commitId: fixed.data!.id,
                                    revisionId: fixed.data!.snapshot.map.revision_id,
                                  })
                                }
                              >
                                从此提交采纳节点
                              </Button>
                            </div>
                          )
                      : undefined
                  }
                />
              </>
            ) : !selected && working.data?.difference ? (
              <WorkbenchPanel title={(working.data.base_commit_number ? 'C' + working.data.base_commit_number : 'V1') + ' → HEAD'}
                description="查看当前工作区相对基线的变更">
                <DiffView difference={working.data.difference} taskTitle={task.title} />
              </WorkbenchPanel>
            ) : !selected && !working.loading ? (
              <section className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-canvas/50 px-6 py-12 text-center">
                <span className="mb-3 grid size-10 place-items-center rounded-full bg-white text-brand shadow-xs">
                  <GitCommitHorizontal size={18} aria-hidden="true" />
                </span>
                <p className="m-0 text-sm font-semibold text-ink">
                  {history.data?.items?.length
                    ? '选择左侧提交查看固定快照'
                    : '尚未建立正式里程碑提交'}
                </p>
                <p className="mt-1.5 mb-0 max-w-md text-xs leading-relaxed text-muted">
                  正式提交会冻结当前简报、研究地图、资料版本、实验与成果，之后可以从任意提交分叉出独立分支并做 A/B 对比。
                </p>
              </section>
            ) : null}
          </div>
        </div>
      )}

      {action && (
        <VersionDialog
          taskTitle={task.title}
          base={action === 'fork' ? `${base}/branches` : branch}
          fromCommit={action === 'fork' ? fixed.data ?? undefined : undefined}
          onClose={() => setAction(null)}
          onSaved={(commit) => {
            setAction(null);
            setSelected(commit.id);
            setRefresh((value) => value + 1);
          }}
          onForked={(created) => {
            setAction(null);
            switchBranch(created.id);
            setRefresh((value) => value + 1);
          }}
        />
      )}
      {writeTarget && (
        <WriteBranchDialog
          task={task}
          branch={writeTarget}
          onClose={() => setWriteTarget(null)}
          onChanged={onChanged}
        />
      )}
      {lifecycle && (
        <BranchLifecycleDialog
          task={task}
          {...lifecycle}
          onChanged={onChanged}
          onRefresh={() => setRefresh((value) => value + 1)}
          onClose={() => setLifecycle(null)}
        />
      )}
      {adoption && (
        <ResearchCommitAdoption
          task={task}
          source={adoption}
          onClose={() => setAdoption(null)}
          onSaved={(next, target) => {
            setAdoption(null);
            setNotice(`已写入「${target}」的当前进展。`);
            setRefresh((value) => value + 1);
            onChanged(next);
          }}
        />
      )}
    </div>
  );
}
