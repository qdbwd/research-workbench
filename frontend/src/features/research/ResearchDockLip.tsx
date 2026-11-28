import { forwardRef, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink, MoreHorizontal, Pause, Play, X } from 'lucide-react';
import { ApiError, api, messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { ResearchAutonomy } from './ResearchAutonomy';
import { ResearchDeliveries } from './ResearchDeliveries';
import {
  displayResearchTitle,
  researchApi,
  researchPath,
  researchPhases,
  researchStatuses,
  type ResearchTask,
} from './api';

type Action = 'pause' | 'resume' | 'cancel';
type ControlRequest = {
  action: Action;
  expected_control_version: number;
  operation_id: string;
};

/** 贴合在聊天输入框圆角后方的极简研发顶檐（参考 Codex / 桌面端挂接条风格）。 */
export const ResearchDockLip = forwardRef<
  HTMLButtonElement,
  {
    task: ResearchTask;
    isRunning?: boolean;
    workingElsewhereBranch?: string | null;
    onOpenPanel: () => void;
    onChanged: (task: ResearchTask) => void;
  }
>(function ResearchDockLip(
  { task, isRunning = false, workingElsewhereBranch, onOpenPanel, onChanged },
  panelTriggerRef,
) {
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<ControlRequest | null>(null);
  const menuBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (!menuBox.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [menuOpen]);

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
      setConfirmingCancel(false);
      setMenuOpen(false);
      onChanged(next);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        pending.current = null;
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
  const canCancel = open || paused || task.status === 'awaiting_acceptance';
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
      className="relative z-[1] mx-3.5 -mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-t-[14px] border border-b-0 border-line bg-[#f3f4f6] px-3.5 pt-2 pb-4.5 text-xs text-control max-md:mx-1.5 max-md:px-2.5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
        <p className="m-0 max-w-[280px] truncate font-semibold text-ink max-md:max-w-[160px]" title={task.title}>
          {shortTitle}
        </p>
        <span className="text-[#cbd5e1] max-sm:hidden" aria-hidden="true">
          ·
        </span>
        <span className="truncate text-muted max-sm:hidden" role="status">
          {statusLabel} · {phaseLabel} · {task.status === 'closed' ? '取消前 ' : ''}
          {task.write_branch_name ?? 'main'}
          {workingElsewhereBranch ? ` · 存量 ${workingElsewhereBranch}` : ''}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          ref={panelTriggerRef}
          type="button"
          onClick={onOpenPanel}
          aria-label="查看研发简报"
          className="inline-flex h-7 cursor-pointer items-center rounded-full border border-transparent bg-transparent px-2.5 text-xs font-medium text-control transition-colors hover:bg-[#e5e7eb] hover:text-ink"
        >
          研发面板
        </button>

        {open && !isRunning && <ResearchAutonomy task={task} onChanged={onChanged} />}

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
          <ResearchDeliveries task={task} onChanged={onChanged} />
        )}

        <div ref={menuBox} className="relative">
          <button
            type="button"
            aria-label="更多研发操作"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
            className="grid size-7 cursor-pointer place-items-center rounded-full border border-transparent bg-transparent text-control hover:bg-[#e5e7eb] hover:text-ink"
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute right-0 bottom-[calc(100%+8px)] z-30 grid w-52 gap-0.5 rounded-2xl border border-[#e8eaed] bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.1)]"
            >
              <Link
                role="menuitem"
                to={researchPath(task.id)}
                state={returnLinkState(location, '返回对话')}
                onClick={() => setMenuOpen(false)}
                className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-ink hover:bg-[#f3f4f6] hover:no-underline"
              >
                <ExternalLink size={14} className="text-control" aria-hidden="true" />
                打开完整工作台
              </Link>
              {task.status !== 'awaiting_acceptance' && (
                <div className="px-1 py-0.5">
                  <ResearchDeliveries task={task} onChanged={onChanged} />
                </div>
              )}
              {open && !isRunning && (
                <button
                  role="menuitem"
                  type="button"
                  disabled={busy}
                  onClick={() => void control('pause')}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-xs font-medium text-ink hover:bg-[#f3f4f6] disabled:opacity-50"
                >
                  <Pause size={14} className="text-control" aria-hidden="true" />
                  暂停研发
                </button>
              )}
              {canCancel && (
                <>
                  <div className="my-1 h-px bg-[#f1f3f5]" />
                  <button
                    role="menuitem"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      setError('');
                      setConfirmingCancel(true);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-xs font-medium text-danger hover:bg-[#fef2f2]"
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

      {!confirmingCancel && error && (
        <div className="w-full">
          <ErrorBox message={error} />
        </div>
      )}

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
