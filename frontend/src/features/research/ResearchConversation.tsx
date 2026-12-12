import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, GitBranch, LockKeyhole, MessageSquare, MessageSquarePlus } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { notifyConversationDirectory } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { Select } from '../../shared/ui/Select';
import {
  activateResearchConversation, bindResearchConversation, researchApi, researchPath,
  type ResearchConversationResult, type ResearchTask,
} from './api';
import type { ResearchBranch } from './ResearchSnapshot';

export const researchContextHint = '已自动加载本分支的 RESEARCH_RULES.md、HANDOFF.md 与研究地图目录，直接输入即可继续。';
const chatPath = (id: string) => '/chat/' + encodeURIComponent(id);
const menuRow = 'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink hover:bg-[#f3f4f6] hover:no-underline focus-visible:bg-[#f3f4f6]';

export function ConversationChoice({ name, value, checked, disabled, onChange, title, badge, children }: {
  name: string; value: string; checked: boolean; disabled?: boolean; title: string; badge?: string;
  children: ReactNode; onChange: () => void;
}) {
  return <label className={`m-0 flex min-w-0 flex-row items-start gap-2.5 rounded-xl border p-3 text-xs ${checked
    ? 'border-[#a5c4b7] bg-[#eef5f2]' : 'border-line bg-white'} ${disabled ? 'opacity-55' : 'cursor-pointer'}`}>
    <input type="radio" name={name} value={value} checked={checked} onChange={onChange}
      aria-label={title} disabled={disabled} className="mt-0.5 shrink-0 accent-brand" />
    <span className="grid min-w-0 gap-1">
      <strong className="flex flex-wrap items-baseline gap-1.5 text-[13px] text-ink">{title}
        {badge && <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-1.5 text-[11px] text-brand">{badge}</span>}
      </strong>
      <span className="text-control">{children}</span>
    </span>
  </label>;
}

export function BranchConversationLinks({ branch, onNavigate, className = menuRow, onActivate, activating }: {
  branch?: ResearchBranch; onNavigate: () => void; className?: string;
  onActivate?: (id: string) => void; activating?: string;
}) {
  return <>
    {branch?.active_conversation && <Link role="menuitem" to={chatPath(branch.active_conversation.id)} onClick={onNavigate} className={className}>
      <MessageSquare size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{branch.active_conversation.title}<span className="block text-[11px] text-brand">当前活跃</span></span>
    </Link>}
    {branch?.history_conversations?.map((conversation) => <div key={conversation.id} className="flex min-w-0 items-center">
      <Link role="menuitem" to={chatPath(conversation.id)} onClick={onNavigate} className={className + ' min-w-0'}>
        <MessageSquare size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{conversation.title}<span className="block text-[11px] text-muted">历史 · 只读</span></span>
      </Link>
      {onActivate && <button type="button" role="menuitem" disabled={Boolean(activating)}
        className="shrink-0 cursor-pointer rounded-lg px-2 py-1.5 text-xs text-brand hover:bg-[#eef5f2] focus-visible:bg-[#eef5f2] disabled:opacity-50"
        onClick={() => onActivate(conversation.id)}>
        {activating === conversation.id ? '切换中…' : '设为活跃'}
      </button>}
    </div>)}
  </>;
}

export function ResearchConversationDialog({ task, branchId, branchName, onChanged, onClose, onConflict }: {
  task: ResearchTask; branchId?: string; branchName?: string;
  onChanged: (task: ResearchTask) => void; onClose: () => void; onConflict?: () => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<{ version: number; message: string } | null>(null);
  const request = useRef<{ version: number; id: string } | null>(null);
  const conflictMessage = conflict?.version === task.control_version ? conflict.message : '';

  async function confirm() {
    if (busy || conflictMessage) return;
    if (request.current?.version !== task.control_version) request.current = { version: task.control_version, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      const result = await bindResearchConversation(task, request.current.id, { mode: 'new', branch_id: branchId });
      onChanged(result.task);
      notifyConversationDirectory({ conversationId: result.conversation.id });
      onClose();
      navigate(chatPath(result.conversation.id));
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'control_conflict') {
        setConflict({ version: task.control_version, message: messageOf(failure) });
        onConflict?.();
      } else setError(messageOf(failure));
    } finally { setBusy(false); }
  }

  return <Dialog title="放弃并新开干净会话" size="narrow" neutralBackdrop busy={busy} onClose={onClose} footer={<>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
    <Button type="button" disabled={busy || Boolean(conflictMessage)} onClick={() => void confirm()}>{busy ? '处理中…' : '新开会话'}</Button>
  </>}>
    <p className="m-0 text-sm text-control">为分支「{branchName ?? task.write_branch_name ?? 'main'}」新开会话。旧会话转为历史，聊天记录与本分支固定文档继续保留。</p>
    <ErrorBox message={conflictMessage || error} />
  </Dialog>;
}

export function WriteBranchDialog({ task, branch, onClose, onChanged, onRefresh }: {
  task: ResearchTask; branch: ResearchBranch; onClose: () => void;
  onChanged: (task: ResearchTask) => void; onRefresh?: () => void;
}) {
  const navigate = useNavigate();
  const conversations = [...(branch.active_conversation ? [branch.active_conversation] : []), ...(branch.history_conversations ?? [])];
  const [choice, selectMode] = useState<'use_existing' | 'new_clean'>(conversations.length ? 'use_existing' : 'new_clean');
  const [selected, selectConversation] = useState(conversations[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const request = useRef<{ signature: string; id: string } | null>(null);

  async function confirm() {
    if (busy || stale || (choice === 'use_existing' && !selected)) return;
    const signature = JSON.stringify([task.write_version, task.control_version, choice, selected]);
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      const operationId = request.current.id;
      const ended = task.status === 'completed' || task.status === 'closed';
      const result = ended ? await bindResearchConversation(task, operationId, {
        mode: choice === 'use_existing' ? 'existing' : 'new', branch_id: branch.id,
        conversation_id: choice === 'use_existing' ? selected : undefined,
      }) : await send<ResearchConversationResult>(researchApi(task.id) + '/write-branch', {
        operation_id: operationId, expected_write_version: task.write_version ?? 1, branch_id: branch.id,
        conversation_mode: choice, ...(choice === 'use_existing' ? { conversation_id: selected } : {}),
      });
      onChanged(result.task);
      notifyConversationDirectory({ conversationId: result.conversation.id });
      onClose();
      navigate(chatPath(result.conversation.id));
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && ['control_conflict', 'write_branch_conflict'].includes(failure.code ?? '')) setStale(true);
    } finally { setBusy(false); }
  }

  return <Dialog title="切换工作分支" busy={busy} onClose={onClose} footer={<>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
    {stale ? <Button type="button" onClick={() => { onRefresh?.(); onClose(); }}>刷新分支</Button>
      : <Button type="button" disabled={busy || (choice === 'use_existing' && !selected)} onClick={() => void confirm()}>确认切换</Button>}
  </>}>
    <div className="grid gap-3" role="radiogroup" aria-label="切换工作分支时的会话选择">
      <p className="m-0 flex items-center gap-2 text-sm text-control"><GitBranch size={16} aria-hidden="true" />目标分支 <strong className="break-all text-brand">{branch.name}</strong></p>
      <ConversationChoice name="switch-conversation" value="use_existing" checked={choice === 'use_existing'}
        disabled={busy || !conversations.length} title="使用该分支已有会话" badge={conversations.length ? '推荐' : undefined}
        onChange={() => selectMode('use_existing')}>
        {conversations.length ? '继续分支的活跃会话，或选中一段历史会话重新激活。' : '目标分支暂无存活会话。'}
      </ConversationChoice>
      {choice === 'use_existing' && <Select aria-label="选择目标分支会话" value={selected} disabled={busy} onValueChange={selectConversation}
        className="w-full [&>button]:w-full">
        {conversations.map((row) => <Select.Option key={row.id} value={row.id}>
          {row.title} · {row.id === branch.active_conversation?.id ? '当前活跃' : '历史 · 选中即激活'}
        </Select.Option>)}
      </Select>}
      <ConversationChoice name="switch-conversation" value="new_clean" checked={choice === 'new_clean'} disabled={busy}
        title="新开干净会话" badge={!conversations.length ? '推荐' : undefined} onChange={() => selectMode('new_clean')}>
        自动加载目标分支的固定文档与研究地图目录，从空白对话开始。
      </ConversationChoice>
      <ErrorBox message={error} />
    </div>
  </Dialog>;
}

export function ResearchReadOnlyBanner({ task, conversationId, onChanged, onRefresh }: {
  task: ResearchTask; conversationId: string; onChanged: (task: ResearchTask) => void; onRefresh?: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<{ version: number; id: string } | null>(null);
  const historical = task.conversation_role === 'history';
  async function activate() {
    if (saving || !task.conversation_branch_id) return;
    if (operation.current?.version !== task.control_version) operation.current = { version: task.control_version, id: crypto.randomUUID() };
    setSaving(true);
    setError('');
    try {
      const result = await activateResearchConversation(task, operation.current.id, task.conversation_branch_id, conversationId);
      notifyConversationDirectory({ conversationId });
      onChanged({ ...result.task, conversation_role: 'active', conversation_branch_id: task.conversation_branch_id,
        conversation_branch_name: task.conversation_branch_name, active_conversation: result.conversation });
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) onRefresh?.();
    } finally { setSaving(false); }
  }
  return <aside aria-label="研发会话归属" className="flex w-full min-w-0 flex-wrap items-center justify-between gap-1.5 rounded-[16px] border border-[#eed7ab] bg-[#fef8ec] px-3 py-2.5 text-xs text-[#80551d]">
    <div className="flex min-w-0 items-start gap-2"><LockKeyhole size={16} className="shrink-0" aria-hidden="true" />
      <p className="m-0 min-w-0 break-words"><strong>{historical ? '分支历史研发会话' : '当前分支会话只读'}</strong> · {task.conversation_branch_name} · 只读</p>
    </div>
    <div className="flex flex-wrap gap-2">
      {historical && task.active_conversation && <Link className="button button-secondary button-compact text-xs" to={chatPath(task.active_conversation.id)}>前往当前活跃会话</Link>}
      {historical ? <Button type="button" compact variant="secondary" disabled={saving} onClick={() => void activate()}>
        重新设为本分支活跃会话
      </Button> : <Link className="button button-secondary button-compact text-xs"
        to={researchPath(task.id) + '?' + new URLSearchParams({ tab: 'commits', branch: task.conversation_branch_id ?? '' })}>选择工作分支</Link>}
    </div>
    <ErrorBox message={error} />
  </aside>;
}

export function ResearchConversationControl({ task, branchId, readonly = false, onChanged, onRefresh }: {
  task: ResearchTask; branchId?: string; readonly?: boolean;
  onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [activating, setActivating] = useState('');
  const [activationError, setActivationError] = useState('');
  const operation = useRef<{ key: string; id: string } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const targetBranchId = branchId ?? task.viewed_branch_id ?? task.head.branch_id ?? task.write_branch_id ?? task.main_branch_id;
  const branches = useResource<{ items: ResearchBranch[] }>(open ? researchApi(task.id) + '/branches' : null, task.control_version);
  const branch = branches.data?.items?.find((item) => item.id === targetBranchId);

  function setMenuOpen(next: boolean) {
    setActivationError('');
    setOpen(next);
  }

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!wrapper.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  async function activate(id: string) {
    if (activating || readonly || !branch || branch.archived_at || task.status !== 'open') return;
    const key = JSON.stringify([task.id, task.control_version, targetBranchId, id]);
    if (operation.current?.key !== key) operation.current = { key, id: crypto.randomUUID() };
    setActivating(id);
    setActivationError('');
    try {
      const result = await activateResearchConversation(task, operation.current.id, targetBranchId, id);
      onChanged(result.task);
      onRefresh();
      notifyConversationDirectory({ conversationId: result.conversation.id });
    } catch (failure) {
      setActivationError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) onRefresh();
    } finally { setActivating(''); }
  }

  function menuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.stopPropagation(); setMenuOpen(false); trigger.current?.focus();
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(wrapper.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length)]?.focus();
  }

  return <div ref={wrapper} className="min-w-0 md:relative" onKeyDown={menuKeys}>
    <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open}
      className="button button-secondary button-compact inline-flex max-w-full items-center gap-1.5 rounded-lg border-[#cde0d8] bg-[#eef5f2] text-xs text-brand"
      onClick={() => setMenuOpen(!open)}>
      <MessageSquare size={14} className="shrink-0" aria-hidden="true" /> 分支会话
      <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
    </button>
    {open && <div role="menu" aria-label="分支会话" className="absolute left-0 top-[calc(100%+6px)] z-30 grid max-h-[45dvh] w-[min(250px,calc(100vw-52px))] gap-0.5 overflow-auto rounded-xl border border-line bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.1)] md:left-auto md:right-0">
      {branches.loading && <p role="status" className="m-0 px-2 py-1 text-xs text-muted">正在读取分支会话…</p>}
      <ErrorBox message={branches.error} />
      <ErrorBox message={activationError} />
      <BranchConversationLinks branch={branch} onNavigate={() => setMenuOpen(false)} activating={activating}
        onActivate={readonly || branch?.archived_at || task.status !== 'open' ? undefined : activate} />
      {!branch && task.home_conversation_id && !branches.loading && <Link role="menuitem" className={menuRow} to={chatPath(task.home_conversation_id)}>
        <ArrowUpRight size={14} aria-hidden="true" /> 前往当前活跃会话
      </Link>}
      <button type="button" role="menuitem" disabled={readonly || Boolean(activating)} className={`${menuRow} disabled:opacity-50`} onClick={() => { setMenuOpen(false); setAdding(true); }}>
        <MessageSquarePlus size={14} className="shrink-0" aria-hidden="true" /> {readonly ? '放弃并新开干净会话（只读禁用）' : '放弃并新开干净会话'}
      </button>
    </div>}
    {adding && <ResearchConversationDialog task={task} branchId={targetBranchId} branchName={branch?.name ?? task.viewed_branch_name ?? task.write_branch_name}
      onChanged={onChanged} onConflict={onRefresh}
      onClose={() => { setAdding(false); requestAnimationFrame(() => trigger.current?.focus()); }} />}
  </div>;
}
