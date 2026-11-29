import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NavLink, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { Archive, ArchiveRestore, Copy, ExternalLink, Eye, EyeOff, FolderInput, GitFork, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { messageOf } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import type { Conversation, ConversationProject } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { ConversationActivity, useApplicationActivity } from '../activity/ApplicationActivity';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { DirectoryMenu, directoryIconButton } from './DirectoryMenu';
import type { DirectoryMenuItem, MenuPoint } from './DirectoryMenu';
import { forkConversation, patchConversation } from './conversationApi';

/** 侧栏会话行。桌面和窄屏的快捷操作共用同一事务入口与确认流程。 */
export function ConversationLink({ chat, onOpen, contained = false, projects = [], onMove, onDrag }: {
  chat: Conversation;
  onOpen?: () => void;
  contained?: boolean;
  projects?: ConversationProject[];
  onMove?: (chat: Conversation, project: string | null) => Promise<void>;
  onDrag?: (chat: Conversation | null) => void;
}) {
  const { refresh } = useWorkspace();
  const { data } = useApplicationActivity();
  const navigate = useNavigate();
  const location = useLocation();
  const currentChat = useMatch('/chat/:conversationId');
  const link = useRef<HTMLAnchorElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<MenuPoint | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [title, setTitle] = useState(chat.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const forkKey = useRef<string | null>(null);
  const view = useRef<string | null>(location.key);

  useEffect(() => {
    view.current = location.key;
    return () => { view.current = null; };
  }, [location.key]);

  const archived = Boolean(chat.archived_at);
  const unread = data?.conversations[chat.id]?.unread ?? chat.manual_unread;
  const path = `/chat/${encodeURIComponent(chat.id)}`;
  const chatUrl = () => new URL(path, window.location.origin).href;
  const archiveLabel = archived ? '恢复' : '归档';
  const pinLabel = chat.pinned ? '取消置顶' : '置顶';
  const PinIcon = chat.pinned ? PinOff : Pin;

  function openMenu(point: MenuPoint, trigger: HTMLElement | null) {
    opener.current = trigger;
    setMenu(point);
  }
  function closeMenu(restoreFocus = true) {
    setMenu(null);
    if (restoreFocus) opener.current?.focus({ preventScroll: true });
  }
  function closeEditor() {
    setEditing(false);
    queueMicrotask(() => link.current?.focus());
  }
  function closeDelete() {
    setDeleting(false);
    queueMicrotask(() => link.current?.focus());
  }

  async function perform(action: () => Promise<void>) {
    // React 的禁用状态在下一次渲染生效；同步锁挡住同一行的双击与快捷键重入。
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function patch(changes: Parameters<typeof patchConversation>[1]) {
    void perform(async () => {
      await patchConversation(chat.id, changes);
      refresh();
    });
  }
  function fork() {
    const origin = location.key;
    void perform(async () => {
      // 网络结果不确定时沿用请求键；确认成功后再次分支才生成新键。
      forkKey.current ??= crypto.randomUUID();
      const result = await forkConversation(chat.id, { request_key: forkKey.current });
      forkKey.current = null;
      if (view.current === origin) {
        navigate(`/chat/${encodeURIComponent(result.id)}`);
        onOpen?.();
      }
      refresh();
    });
  }
  function copy(value: string, label: string) {
    void perform(async () => {
      await navigator.clipboard.writeText(value);
      setNotice(label);
    });
  }

  const archiveAction = () => patch({ archived: !archived });
  const deleteItem = { label: '永久删除', icon: Trash2, danger: true, action: () => setDeleting(true) };
  const menuItems: (DirectoryMenuItem | null)[] = [
    ...(!archived ? [
      { label: '重命名', icon: Pencil, shortcut: 'R', action: () => { setTitle(chat.title); setError(''); setEditing(true); } },
      { label: pinLabel, icon: PinIcon, shortcut: 'P', action: () => patch({ pinned: !chat.pinned }) },
      { label: unread ? '标记为已读' : '标记为未读', icon: unread ? Eye : EyeOff, shortcut: 'U', action: () => patch({ manual_unread: !unread }) },
    ] : []),
    ...(!archived && onMove ? [{
      label: '项目', icon: FolderInput, children: [
        ...projects.map(project => ({
          id: project.id, label: project.name, checked: project.id === chat.project_id,
          action: () => { if (project.id !== chat.project_id) void perform(() => onMove(chat, project.id)); },
        })),
        { id: 'unfiled', label: '移出项目（最近）', checked: !chat.project_id, action: () => { if (chat.project_id) void perform(() => onMove(chat, null)); } },
      ],
    }] : []),
    ...(!archived ? [null] : []),
    { label: '复制', icon: Copy, children: [
      { label: '复制会话链接', action: () => copy(chatUrl(), '已复制会话链接') },
      { label: '复制会话 ID', action: () => copy(chat.id, '已复制会话 ID') },
    ] },
    { label: '分支会话', icon: GitFork, action: fork },
    { label: '在新窗口中打开', icon: ExternalLink, shortcut: 'W', action: () => { window.open(chatUrl(), '_blank', 'noopener,noreferrer'); } },
    null,
    { label: archiveLabel, icon: archived ? ArchiveRestore : Archive, shortcut: 'A', action: archiveAction },
    deleteItem,
  ];

  return (
    <>
      <div role="group" aria-label={chat.title}
        className={`group/row flex min-w-0 items-center gap-1 rounded-lg px-1.5 hover:bg-[#eceef0] ${currentChat?.params.conversationId === chat.id ? 'bg-[#e6f0ec] text-brand' : 'text-control'}`}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!inFlight.current) openMenu({ x: event.clientX, y: event.clientY }, link.current);
        }}>
        <NavLink
          ref={link}
          to={path}
          title={chat.title}
          className="min-w-0 flex-1 truncate rounded px-0.5 py-1.5 text-xs text-inherit hover:no-underline [&.active]:font-medium"
          onClick={onOpen}
          draggable={!archived && Boolean(onDrag) && !contained}
          onDragStart={(event) => {
            if (!onDrag || contained || archived) return;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-knowledgeops-conversation', chat.id);
            onDrag(chat);
          }}
          onDragEnd={() => onDrag?.(null)}
          onKeyDown={(event) => {
            if (!inFlight.current && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openMenu({ x: rect.left, y: rect.bottom }, event.currentTarget);
            }
          }}
        >
          {chat.title}
        </NavLink>
        {archived ? <div className="flex shrink-0 items-center gap-1.5 text-[11px]">
          <button type="button" className="rounded px-0.5 text-brand hover:underline" disabled={busy} onClick={archiveAction}>恢复</button>
          <button type="button" className="rounded px-0.5 text-danger hover:underline" disabled={busy} onClick={() => setDeleting(true)}>删除</button>
        </div> : <>
          <span className="flex shrink-0 items-center gap-1 md:group-hover/row:hidden md:group-focus-within/row:hidden">
            {chat.pinned && <Pin size={12} strokeWidth={1.7} className="text-muted" aria-label="已置顶" />}
            <ConversationActivity id={chat.id} manualUnread={chat.manual_unread} />
          </span>
          <div className="hidden shrink-0 items-center gap-0.5 group-hover/row:flex group-focus-within/row:flex max-md:flex">
            <button type="button" className={directoryIconButton} disabled={busy}
              aria-label="归档会话" title="归档会话" onClick={archiveAction}>
              <Archive size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
            <button type="button" className={directoryIconButton} disabled={busy}
              aria-label={pinLabel + '会话'} title={pinLabel + '会话'} aria-pressed={Boolean(chat.pinned)}
              onClick={() => patch({ pinned: !chat.pinned })}>
              <PinIcon size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
            <button type="button" className={directoryIconButton} disabled={busy}
              aria-label={`会话“${chat.title}”的选项`} title="更多操作" aria-haspopup="menu" aria-expanded={Boolean(menu)}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                openMenu({ x: rect.left, y: rect.bottom + 3 }, event.currentTarget);
              }}>
              <MoreHorizontal size={14} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </div>
        </>}
      </div>
      {menu && <DirectoryMenu point={menu} label="会话选项" items={menuItems} contained={contained} onClose={closeMenu} />}
      {notice && <p className="mx-2 mb-1 text-[11px] text-brand" role="status">{notice}</p>}
      {error && !editing && <p className="mx-2 mb-1 break-words text-[11px] text-danger" role="alert">{error}</p>}
      {editing && (
        <Dialog title="重命名会话" size="small" onClose={closeEditor} busy={busy}>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (!title.trim()) return;
            void perform(async () => {
              await patchConversation(chat.id, { title: title.trim() });
              refresh();
              closeEditor();
            });
          }}>
            <label className="mb-3">会话名称
              <input autoFocus maxLength={300} value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <ErrorBox message={error} />
            <div className="flex justify-end gap-2">
              <Button type="button" className="button-secondary" disabled={busy} onClick={closeEditor}>取消</Button>
              <Button type="submit" disabled={busy || !title.trim()}>保存名称</Button>
            </div>
          </form>
        </Dialog>
      )}
      {deleting && createPortal(
        <DeleteConversationDialog conversationId={chat.id} onClose={closeDelete} onDeleted={() => {
          setDeleting(false);
          if (currentChat?.params.conversationId === chat.id) {
            onOpen?.();
            navigate('/', { replace: true });
          }
        }} />, document.body,
      )}
    </>
  );
}
