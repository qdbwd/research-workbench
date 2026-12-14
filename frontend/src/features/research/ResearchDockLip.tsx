import { forwardRef, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Check, ChevronDown, ExternalLink, GitBranch, MoreHorizontal, Package, Pause, Play, Plus, Sparkles, X } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { notifyConversationDirectory } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { StatusPill } from '../../shared/ui/StatusPill';
import { BranchConversationLinks, ResearchConversationDialog, WriteBranchDialog } from './ResearchConversation';
import { CompleteDialog, ReopenDialog } from './ResearchControls';
import { ResearchDeliveries } from './ResearchDeliveries';
import { VersionDialog, type ResearchBranch, type ResearchCommit } from './ResearchCommits';
import {
  displayResearchTitle,
  researchApi,
  researchPath,
  researchPhases,
  researchStatuses,
  type ResearchTask,
} from './api';

type Action = 'pause' | 'resume' | 'cancel' | 'reopen' | 'complete';
type ControlRequest = {
  action: Action;
  expected_control_version: number;
  operation_id: string;
};

const menuRowBase = 'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium hover:no-underline disabled:opacity-50';
const menuRowDefault = menuRowBase + ' text-ink hover:bg-[#f3f4f6] focus-visible:bg-[#f3f4f6]';
const menuRowSelected = menuRowBase + ' bg-[#eef5f2] text-brand hover:bg-[#eef5f2] focus-visible:bg-[#eef5f2]';
const menuRowDanger = menuRowBase + ' text-danger hover:bg-[#fef2f2] focus-visible:bg-[#fef2f2]';
const menuSurface = 'absolute bottom-[calc(100%+8px)] z-30 grid gap-0.5 rounded-xl border border-line bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.1)]';

function moveMenuFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])'));
  if (!items.length) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'Home' || (event.key === 'ArrowDown' && index < 0)) items[0]?.focus();
  else if (event.key === 'End' || index < 0) items.at(-1)?.focus();
  else items[(index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus();
}

/** 输入框托盘顶行的研发状态和快捷操作，窄屏允许随可用空间换行。 */
export const ResearchDockLip = forwardRef<
  HTMLButtonElement,
  {
    task: ResearchTask;
    isRunning?: boolean;
    workingElsewhereBranch?: string | null;
    onOpenPanel: () => void;
    onOpenTopic?: (id: string) => void;
    onChanged: (task: ResearchTask) => void;
  }
>(function ResearchDockLip(
  { task, isRunning = false, workingElsewhereBranch, onOpenPanel, onOpenTopic, onChanged },
  panelTriggerRef,
) {
  const location = useLocation();
  const navigate = useNavigate();
  const [openMenu, setOpenMenu] = useState<'branch' | 'more' | null>(null);
  const [forkSource, setForkSource] = useState<{ commit: ResearchCommit; canForkHistory: boolean } | null>(null);
  const [branchRefresh, setBranchRefresh] = useState(0);
  const [completing, setCompleting] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [writeTarget, setWriteTarget] = useState<ResearchBranch | null>(null);
  const [newConversation, setNewConversation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<ControlRequest | null>(null);
  const menuBox = useRef<HTMLDivElement>(null);
  const branchBox = useRef<HTMLDivElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const branchTrigger = useRef<HTMLButtonElement>(null);
  const base = researchApi(task.id);
  const currentBranchId = task.conversation_branch_id ?? task.viewed_branch_id ?? task.head.branch_id ?? task.write_branch_id ?? task.main_branch_id;
  const currentBranchName = task.conversation_branch_name ?? task.viewed_branch_name ?? task.write_branch_name ?? 'main';
  const branchQuery = `?branch=${encodeURIComponent(currentBranchId)}`;
  const branches = useResource<{ items: ResearchBranch[] }>(openMenu === 'branch' ? base + '/branches' : null,
    `${task.control_version}:${task.write_version}:${task.head.id}:${branchRefresh}`);
  const current = branches.data?.items?.find(({ id }) => id === currentBranchId);

  useEffect(() => {
    if (!openMenu) return;
    const outside = (event: PointerEvent) => {
      if (!(openMenu === 'branch' ? branchBox : menuBox).current?.contains(event.target as Node)) setOpenMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenu(null);
        (openMenu === 'branch' ? branchTrigger : moreTrigger).current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [openMenu]);

  async function openFork() {
    const commitId = current?.latest_commit_id ?? current?.fork_commit_id;
    const fromBranch = current?.latest_commit_id ? currentBranchId
      : branches.data?.items?.find(({ commits }) => commits?.some(({ id }) => id === commitId))?.id;
    if (!commitId || !fromBranch || busy) return;
    setBusy(true);
    setError('');
    try {
      const commit = await api<ResearchCommit>(`${base}/branches/${encodeURIComponent(fromBranch)}/commits/${encodeURIComponent(commitId)}`);
      setForkSource({ commit, canForkHistory: Boolean(branches.data?.items.find((branch) => branch.id === fromBranch)?.active_conversation) });
      setOpenMenu(null);
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  async function control(action: Action) {
    if (busy) return;
    if (
      pending.current?.action !== action ||
      pending.current.expected_control_version !== task.control_version
    ) {
      pending.current = {
        action,
        expected_control_version: task.control_version,
        operation_id: crypto.randomUUID(),
      };
    }
    setBusy(true);
    setError('');
    try {
      const next = await send<ResearchTask>(`${researchApi(task.id)}/control`, pending.current);
      pending.current = null;
      setCompleting(false);
      setReopening(false);
      setConfirmingCancel(false);
      setOpenMenu(null);
      onChanged(next);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        pending.current = null;
        setCompleting(false);
        setReopening(false);
        setConfirmingCancel(false);
        try {
          onChanged(await api<ResearchTask>(researchApi(task.id)));
        } catch (readError) {
          setError(messageOf(readError));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const open = task.status === 'open';
  const paused = task.status === 'paused';
  const canRestart = task.status === 'closed' || task.status === 'completed';
  const canCancel = task.status === 'completed' || open || paused || task.status === 'awaiting_acceptance';
  const phaseLabel = researchPhases[task.head.state.phase] ?? task.head.state.phase;
  const statusLabel = researchStatuses[task.status] ?? task.status;
  const shortTitle = displayResearchTitle(task.title, 28);
  const dotClass =
    isRunning
      ? 'bg-[#16a34a] shadow-[0_0_0_3px_rgba(22,163,74,0.18)]'
      : paused || task.status === 'awaiting_acceptance'
        ? 'bg-[#d97706]'
        : task.status === 'closed'
          ? 'bg-[#9ca3af]'
          : 'bg-brand';

  return (
    <section
      aria-label="当前研发任务"
      className="relative flex min-w-0 flex-1 flex-wrap items-center justify-between gap-1.5 text-xs text-control"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
        <p className="m-0 max-w-[190px] truncate font-medium text-ink max-md:max-w-[calc(100%_-_15px)]" title={task.title}>
          {shortTitle}
        </p>
        <span className="text-[#cbd5e1] max-md:hidden" aria-hidden="true">
          ·
        </span>
        <span className="truncate text-muted" role="status">
          {statusLabel} · {phaseLabel}
        </span>
        <div ref={branchBox} className="min-w-0 md:relative" onKeyDown={moveMenuFocus}>
          <button ref={branchTrigger} type="button" aria-label={`切换写入分支 · ${currentBranchName}`}
            aria-haspopup="menu" aria-expanded={openMenu === 'branch'}
            onClick={() => setOpenMenu((open) => open === 'branch' ? null : 'branch')}
            className="inline-flex h-6 max-w-[min(210px,65vw)] items-center gap-1 rounded-full border border-line bg-white px-2.5 text-[11.5px] font-medium text-control hover:bg-[#f3f4f6]">
            <GitBranch size={12} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{currentBranchName}</span>
            <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
          </button>
          {openMenu === 'branch' && <div role="menu" aria-label="切换当前会话写入分支"
            className={menuSurface + ' left-0 max-h-[45dvh] w-[min(260px,calc(100vw-36px))] overflow-y-auto'}>
            <div className="px-2.5 py-1.5 text-[11px] font-semibold text-muted">切换工作分支</div>
            {branches.loading && !branches.data && <p className="m-0 px-2.5 py-1 text-muted" role="status">正在读取分支…</p>}
            <ErrorBox message={branches.error} />
            {branches.data?.items?.filter((branch) => !branch.archived_at).map((branch) => {
              const selected = branch.id === currentBranchId;
              const latest = branch.commits?.[0];
              const fork = branch.fork_source;
              const note = [latest?.short_hash ? '#' + latest.short_hash : null,
                fork ? '分叉自 #' + fork.short_hash : branch.id === task.main_branch_id ? '默认工作线' : null].filter(Boolean).join(' · ');
              return <button type="button" role="menuitemradio" aria-checked={selected} key={branch.id}
                disabled={busy || (!selected && !open && !(canRestart && branch.fork_commit_id && branch.head?.number === 1))}
                className={selected ? menuRowSelected : menuRowDefault}
                onClick={() => {
                  if (selected) { setOpenMenu(null); branchTrigger.current?.focus(); }
                  else { setOpenMenu(null); setWriteTarget(branch); }
                }}>
                <GitBranch size={13} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{branch.name}{note && <span className="block text-[11px] font-normal text-muted">{note}</span>}</span>
                {selected && <Check size={13} className="shrink-0" aria-hidden="true" />}
              </button>;
            })}
            <div role="separator" className="my-1 border-t border-line" />
            <button role="menuitem" type="button" disabled={busy || !(current?.latest_commit_id || current?.fork_commit_id)}
              className={menuRowDefault} onClick={() => void openFork()}>
              <Plus size={14} aria-hidden="true" /> 从当前提交分叉新分支…
            </button>
            <BranchConversationLinks branch={current} onNavigate={() => setOpenMenu(null)} className={menuRowDefault} />
            <button role="menuitem" type="button" disabled={busy}
              className={menuRowDefault} onClick={() => { setOpenMenu(null); setNewConversation(true); }}>
              <Sparkles size={14} aria-hidden="true" /> 放弃并新开干净会话
            </button>
          </div>}
        </div>
        {workingElsewhereBranch && <span className="text-muted">存量 {workingElsewhereBranch}</span>}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          ref={panelTriggerRef}
          type="button"
          onClick={onOpenPanel}
          aria-label="查看研发简报"
          className="inline-flex h-7 cursor-pointer items-center rounded-full border border-line bg-white px-2.5 text-xs font-medium text-control transition-colors hover:bg-[#e5e7eb] hover:text-ink"
        >
          研发面板
        </button>

        {open && isRunning && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void control('pause')}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-[#d1d5db] bg-white px-2.5 text-xs font-medium text-brand shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:bg-[#eef5f2] disabled:opacity-50"
          >
            <Pause size={12} aria-hidden="true" /> 暂停
          </button>
        )}

        {paused && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void control('resume')}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-[#d1d5db] bg-white px-2.5 text-xs font-medium text-brand shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:bg-[#eef5f2] disabled:opacity-50"
          >
            <Play size={12} aria-hidden="true" /> 继续
          </button>
        )}

        {task.status === 'awaiting_acceptance' && (
          <ResearchDeliveries task={task} branchId={currentBranchId} />
        )}

        <div ref={menuBox} className="relative" onKeyDown={moveMenuFocus}>
          <button
            ref={moreTrigger}
            type="button"
            aria-label="更多研发操作"
            aria-haspopup="menu"
            aria-expanded={openMenu === 'more'}
            onClick={() => setOpenMenu((open) => open === 'more' ? null : 'more')}
            className="grid size-7 cursor-pointer place-items-center rounded-full border border-line bg-white text-control hover:bg-[#e5e7eb] hover:text-ink"
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
          {openMenu === 'more' && (
            <div
              role="menu"
              aria-label="更多研发操作"
              className={menuSurface + ' right-0 w-52'}
            >
              <Link
                role="menuitem"
                to={researchPath(task.id) + branchQuery}
                state={returnLinkState(location, '返回对话')}
                onClick={() => setOpenMenu(null)}
                className={menuRowDefault}
              >
                <ExternalLink size={14} className="text-control" aria-hidden="true" />
                打开完整工作台
              </Link>
              <Link role="menuitem" className={menuRowDefault} to={`${researchPath(task.id)}?tab=deliveries&branch=${encodeURIComponent(currentBranchId)}`}
                state={returnLinkState(location, '返回对话')} onClick={() => setOpenMenu(null)}>
                <Package size={14} aria-hidden="true" /> 研发成果
                {task.status === 'awaiting_acceptance' && <span className="ml-auto"><StatusPill tone="warning">1</StatusPill></span>}
              </Link>
              {open && !isRunning && (
                <button
                  role="menuitem"
                  type="button"
                  disabled={busy}
                  onClick={() => void control('pause')}
                  className={menuRowDefault}
                >
                  <Pause size={14} className="text-control" aria-hidden="true" />
                  暂停研发
                </button>
              )}
              {task.status === 'closed' && <button role="menuitem" type="button" className={menuRowDefault}
                disabled={busy} onClick={() => { setOpenMenu(null); setError(''); setReopening(true); }}>
                <Play size={14} aria-hidden="true" />重新打开任务
              </button>}
              {open && (task.workbench?.has_accepted_delivery || task.workbench?.latest_delivery?.status === 'accepted') && (
                <button
                  role="menuitem"
                  type="button"
                  className={menuRowDefault}
                  disabled={busy}
                  onClick={() => { setOpenMenu(null); setError(''); setCompleting(true); }}
                >
                  <Check size={14} className="shrink-0 text-control" aria-hidden="true" />
                  标记为已完成
                </button>
              )}
              {canCancel && (
                <>
                  <div className="my-1 h-px bg-[#f1f3f5]" role="separator" />
                  <button
                    role="menuitem"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setOpenMenu(null);
                      setError('');
                      setConfirmingCancel(true);
                    }}
                    className={menuRowDanger}
                  >
                    <X size={14} aria-hidden="true" />
                    取消任务
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {(task.status === 'awaiting_acceptance' || task.status === 'completed') && (
        <div
          role="note"
          className="order-last flex min-w-0 basis-full flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] px-2.5 py-1.5 text-[11.5px] text-[#80551d]"
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {task.status === 'awaiting_acceptance'
              ? '待验收写锁 · 当前对话仅支持只读核对问答，退回修订后恢复写入。'
              : '已验收里程碑 · 当前对话仅支持只读核对问答，不可修改研究地图与固定文档。'}
          </span>
          {task.status === 'awaiting_acceptance' ? (
            <Link
              to={`${researchPath(task.id)}?tab=deliveries&branch=${encodeURIComponent(currentBranchId)}`}
              state={returnLinkState(location, '返回对话')}
              className="button button-secondary button-compact text-[11.5px]"
            >
              去成果页验收 ↗
            </Link>
          ) : (
            <Link
              to={`${researchPath(task.id)}?tab=deliveries&branch=${encodeURIComponent(currentBranchId)}${
                task.workbench?.latest_delivery?.id ? `&delivery=${encodeURIComponent(task.workbench.latest_delivery.id)}&action=restart` : ''
              }`}
              state={returnLinkState(location, '返回对话')}
              className="button button-secondary button-compact text-[11.5px] text-brand"
            >
              开启新一轮
            </Link>
          )}
        </div>
      )}
      {task.current_topic && onOpenTopic && <div className="order-last flex min-w-0 basis-full">
        <Button type="button" variant="secondary" compact className="max-w-full rounded-full border-[#cde0d8] bg-[#eef5f2] text-brand"
          title={task.current_topic.question} onClick={() => onOpenTopic(task.current_topic!.id)}>
          <span className="min-w-0 truncate">当前议题 · {task.current_topic.question}</span>
        </Button>
      </div>}
      {completing && open && <CompleteDialog busy={busy} error={error}
        onClose={() => setCompleting(false)} onConfirm={() => void control('complete')} />}
      {reopening && task.status === 'closed' && <ReopenDialog busy={busy} error={error}
        onClose={() => setReopening(false)} onConfirm={() => void control('reopen')} />}
      {!confirmingCancel && !reopening && !completing && error && (
        <div className="w-full">
          <ErrorBox message={error} />
        </div>
      )}

      {forkSource && <VersionDialog base={base + '/branches'} taskTitle={task.title} fromCommit={forkSource.commit}
        canForkHistory={forkSource.canForkHistory} onClose={() => setForkSource(null)}
        onForked={(created) => {
          setForkSource(null);
          if (created.conversation) {
            notifyConversationDirectory({ conversationId: created.conversation.id });
            navigate('/chat/' + encodeURIComponent(created.conversation.id));
          } else { setOpenMenu('branch'); setBranchRefresh((value) => value + 1); }
        }} />}
      {writeTarget && <WriteBranchDialog task={task} branch={writeTarget}
        onClose={() => setWriteTarget(null)} onChanged={onChanged} onRefresh={() => setBranchRefresh((value) => value + 1)} />}
      {newConversation && <ResearchConversationDialog task={task} branchId={currentBranchId} branchName={currentBranchName}
        onChanged={onChanged} onClose={() => setNewConversation(false)} />}

      {confirmingCancel && (
        <Dialog
          title="取消研发任务？"
          busy={busy}
          onClose={() => setConfirmingCancel(false)}
          footer={
            <>
              <Button
                type="button"
                className="button-secondary rounded-full"
                disabled={busy}
                onClick={() => setConfirmingCancel(false)}
              >
                返回
              </Button>
              <Button
                type="button"
                className="rounded-full border-danger bg-danger text-white"
                disabled={busy}
                onClick={() => void control('cancel')}
              >
                {busy ? '正在取消…' : '确认取消任务'}
              </Button>
            </>
          }
        >
          <p>取消将结束本次研发。已保存的聊天、简报和材料可以继续查看。</p>
          <ErrorBox message={error} />
        </Dialog>
      )}
    </section>
  );
});
