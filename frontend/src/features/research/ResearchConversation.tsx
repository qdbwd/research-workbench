import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUpRight, ChevronDown, Link2, Link2Off, MessageSquarePlus } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApiError, messageOf, useResource } from '../../shared/api/api';
import type { Conversation } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { Select } from '../../shared/ui/Select';
import { returnLinkState } from '../../shared/ui/Workbench';
import { bindResearchConversation, displayResearchTitle, unbindResearchConversation, type ResearchTask } from './api';

type Intent = 'new' | 'existing' | 'unbind';
const menuRowBase = 'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:no-underline';
const menuRowDefault = menuRowBase + ' text-ink hover:bg-[#f3f4f6] focus-visible:bg-[#f3f4f6]';
const menuRowDanger = menuRowBase + ' text-danger hover:bg-[#fef2f2] focus-visible:bg-[#fef2f2]';
const labels: Record<Intent, string> = { new: '新开研究会话', existing: '关联空闲会话', unbind: '解除会话关联' };

export function ResearchConversationDialog({ task, intent, branchId, branchName, onChanged, onClose, onConflict }: {
  task: ResearchTask; intent: Intent; branchId?: string; branchName?: string;
  onChanged: (task: ResearchTask) => void; onClose: () => void; onConflict?: () => void;
}) {
  const navigate = useNavigate();
  const [conversationId, setConversationId] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [controlConflict, setControlConflict] = useState<{ version: number; message: string } | null>(null);
  const conflict = controlConflict?.version === task.control_version;
  const key = useRef<{ signature: string; id: string } | null>(null);
  const directory = useResource<Conversation[]>(intent === 'existing' ? '/api/conversations?include_trials=false&include_archived=true' : null);
  const candidates = Array.isArray(directory.data) ? directory.data.filter((row) =>
    !row.archived_at && row.id !== task.home_conversation_id && row.title.toLowerCase().includes(search.trim().toLowerCase())) : [];
  const chosen = candidates.find((row) => row.id === conversationId);

  async function confirm() {
    if (busy || conflict || (intent === 'existing' && !chosen)) return;
    const signature = JSON.stringify([task.control_version, intent, branchId, chosen?.id]);
    if (key.current?.signature !== signature) key.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    try {
      if (intent === 'unbind') onChanged(await unbindResearchConversation(task, key.current.id));
      else {
        const result = await bindResearchConversation(task, key.current.id, {
          mode: intent, ...(branchId ? { branch_id: branchId } : {}), ...(chosen ? { conversation_id: chosen.id } : {}),
        });
        onChanged(result.task);
        if (intent === 'new') navigate('/chat/' + encodeURIComponent(result.conversation.id));
      }
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'control_conflict') {
        setControlConflict({ version: task.control_version, message: messageOf(failure) });
        onConflict?.();
      } else {
        setError(messageOf(failure));
      }
    } finally { setBusy(false); }
  }

  const branch = branchName ?? task.write_branch_name ?? 'main';
  return <Dialog title={labels[intent]} size="narrow" neutralBackdrop busy={busy} onClose={onClose} footer={<>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>返回</Button>
    <Button type="button" disabled={busy || conflict || (intent === 'existing' && !chosen)}
      onClick={() => void confirm()}>{busy ? '处理中…' : intent === 'new' ? '新开会话' : intent === 'existing' ? '确认关联' : '解除关联'}</Button>
  </>}>
    {intent === 'new' && <p className="m-0 text-sm text-control">为分支「{branch}」创建一段新的研究会话。旧会话保留全部历史。</p>}
    {intent === 'unbind' && <p className="m-0 text-sm text-control">任务留在工作台。当前会话恢复普通对话，聊天历史和研发进展都会保留。</p>}
    {intent === 'existing' && <div className="grid gap-2.5">
      <p className="m-0 text-xs text-control">关联时会核对目标会话的运行和研发状态。</p>
      <input type="search" aria-label="搜索会话" placeholder="搜索会话标题…" value={search}
        onChange={(event) => { setSearch(event.target.value); setConversationId(''); }}
        className="w-full rounded-lg border border-line px-3 py-2 text-sm" />
      <Select aria-label="选择空闲会话" value={conversationId} onValueChange={setConversationId} disabled={busy || directory.loading}
        className="w-full [&>button]:w-full">
        <Select.Option value="" disabled>选择会话</Select.Option>
        {candidates.map((row) => <Select.Option key={row.id} value={row.id}>{row.title}</Select.Option>)}
      </Select>
      {directory.loading && <p role="status" className="m-0 text-xs text-muted">正在读取会话…</p>}
      {!directory.loading && !directory.error && !candidates.length && <p className="m-0 text-xs text-muted">没有匹配的会话。</p>}
    </div>}
    <ErrorBox message={(conflict ? controlConflict?.message : error) || directory.error} />
  </Dialog>;
}

export function ResearchConversationControl({ task, onChanged, onRefresh }: {
  task: ResearchTask; onChanged: (task: ResearchTask) => void; onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [intent, setIntent] = useState<Intent | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const location = useLocation();
  const home = task.home_conversation_id;
  const projectedTitle = task.workbench?.home_conversation_title;
  const directory = useResource<Conversation[]>(home && !projectedTitle ? '/api/conversations?include_archived=true' : null, task.control_version);
  const title = projectedTitle ?? (Array.isArray(directory.data) ? directory.data.find((row) => row.id === home)?.title : undefined);
  const shortTitle = title ? displayResearchTitle(title, 32) : null;

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!wrapper.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function menuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(wrapper.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) (event.key === 'ArrowDown' ? items[0] : items.at(-1))?.focus();
    else items[(index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus();
  }

  function action(value: Intent) { setOpen(false); setIntent(value); }
  function closeDialog() { setIntent(null); requestAnimationFrame(() => trigger.current?.focus()); }
  return <div ref={wrapper} className="min-w-0 md:relative" onKeyDown={menuKeys}>
    <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open}
      className="button button-secondary button-compact inline-flex max-w-full items-center gap-1.5 rounded-lg border-[#cde0d8] bg-[#eef5f2] text-xs text-brand"
      onClick={() => setOpen(!open)}>
      <Link2 size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate" title={title}>{home ? '已关联会话' + (shortTitle ? '：' + shortTitle : '') : '未关联会话'}</span>
      <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
    </button>
    {open && <div role="menu" aria-label="会话与任务关联"
      className="absolute right-0 top-[calc(100%+6px)] z-20 grid w-[min(260px,calc(100vw-36px))] gap-0.5 rounded-xl border border-line bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.1)]">
      <p className="m-0 px-2.5 py-1.5 text-[11px] font-semibold text-muted">会话与任务关联</p>
      {home && <Link role="menuitem" to={'/chat/' + encodeURIComponent(home)} state={returnLinkState(location, '返回研发工作台')}
        className={menuRowDefault} onClick={() => setOpen(false)}><ArrowUpRight size={14} aria-hidden="true" /> 打开当前对话</Link>}
      <button type="button" role="menuitem" className={menuRowDefault} onClick={() => action('new')}>
        <MessageSquarePlus size={14} className="shrink-0" aria-hidden="true" />
        <span>{home ? '为当前分支新开干净会话' : '新开研究会话'}
          {home && <span className="block text-[11px] text-muted">旧会话保留全部历史</span>}</span>
      </button>
      <button type="button" role="menuitem" className={menuRowDefault} onClick={() => action('existing')}>
        <Link2 size={14} aria-hidden="true" /> {home ? '关联到其他空闲会话…' : '关联空闲会话…'}
      </button>
      {home && <>
        <div role="separator" className="my-1 border-t border-line" />
        <button type="button" role="menuitem" className={menuRowDanger} onClick={() => action('unbind')}>
          <Link2Off size={14} className="shrink-0" aria-hidden="true" />
          <span>解除会话关联<span className="block text-[11px] text-muted">任务留在工作台，原会话恢复普通对话</span></span>
        </button>
      </>}
    </div>}
    {intent && <ResearchConversationDialog task={task} intent={intent} onChanged={onChanged} onClose={closeDialog} onConflict={onRefresh}
      branchId={task.status === 'open' && intent !== 'unbind' ? task.write_branch_id ?? task.main_branch_id : undefined} />}
  </div>;
}
