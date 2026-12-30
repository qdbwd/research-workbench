import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ChevronDown, Folder, FolderOpen, FolderPlus, List, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, X } from 'lucide-react';
import { api, messageOf, send, usePagedResource, useResource } from '../../shared/api/api';
import { DIRECTORY_REFRESH_EVENT, useWorkspace, type DirectoryRefreshDetail } from '../../shared/state/workspace';
import type { Conversation, ConversationProject } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { useActivityDirectoryIds } from '../activity/ApplicationActivity';
import { ConversationLink } from './ConversationLink';
import { ConversationProjectDialog } from './ConversationProjectDialog';
import { DirectoryMenu, directoryIconButton } from './DirectoryMenu';
import type { MenuPoint } from './DirectoryMenu';
import { archiveProjectConversations, conversationProjectPath, conversationProjectsPath, moveConversation, patchConversationProject } from './conversationApi';

const expansionKey = 'knowledgeops:conversation-directory-expansion';
const sectionButton = 'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-muted hover:bg-[#eceef0]';
type Expansion = { projects: string[]; recent: boolean };
type DirectoryRows = ReturnType<typeof usePagedResource<Conversation>>;
type DirectoryActions = {
  projects: ConversationProject[];
  move: (chat: Conversation, destination: string | null) => Promise<void>;
  drag: (chat: Conversation | null) => void;
  onOpen?: () => void;
};

function readExpansion(fallback: Expansion = { projects: [], recent: true }): Expansion {
  try {
    const value = JSON.parse(localStorage.getItem(expansionKey) ?? 'null');
    if (value && Array.isArray(value.projects)) {
      return {
        projects: value.projects.filter((id: unknown): id is string => typeof id === 'string'),
        recent: value.recent !== false,
      };
    }
  } catch {
    // 浏览器限制本地存储时，折叠状态仍可在当前页面使用。
  }
  return fallback;
}

function pagePath(project: string | null, q: string, archived: 'active' | 'only' = 'active') {
  const params = new URLSearchParams({ limit: '12', archived });
  if (project !== null) params.set('project', project);
  if (q) params.set('q', q);
  return '/api/conversations/page?' + params.toString();
}

const contains = (title: string, query: string) => title.toLocaleLowerCase().includes(query.toLocaleLowerCase());

function ChatRows({ label, rows, actions, query = '', preview, onExpand }: {
  label: string;
  rows: DirectoryRows;
  actions: DirectoryActions;
  query?: string;
  preview?: boolean;
  onExpand?: () => void;
}) {
  const { refresh } = useWorkspace();
  // 服务端 q 同时匹配正文，侧栏只显示标题命中，全文检索仍在「全部会话」。
  const matches = query ? rows.data.filter(chat => contains(chat.title, query)) : rows.data;
  const shown = preview ? matches.slice(0, 5) : matches;
  const hidden = preview ? (rows.total ?? matches.length) - shown.length : 0;
  useActivityDirectoryIds(shown.filter(chat => !chat.archived_at).map(chat => chat.id));
  return <section aria-label={label} className="min-w-0 space-y-0.5">
    {shown.map(chat => <ConversationLink key={chat.id} chat={chat} projects={actions.projects}
      onMove={actions.move} onDrag={actions.drag} onOpen={actions.onOpen} contained={Boolean(actions.onOpen)} />)}
    {rows.loading && !shown.length && <p className="mx-2.5 my-1 text-xs text-muted" role="status">正在加载会话…</p>}
    {!rows.loading && !rows.error && !shown.length && !rows.next && <p className="mx-2.5 my-1 text-xs text-muted">
      {query ? '没有匹配的会话' : '还没有对话'}
    </p>}
    {rows.notice && <p className="mx-2.5 my-1 text-xs text-muted" role="status">{rows.notice}</p>}
    {rows.error && <>
      <ErrorBox message={rows.error} />
      <Button className="button-quiet text-xs" onClick={refresh}>重试</Button>
    </>}
    {hidden > 0 && <button type="button" className="rounded px-2 py-1 text-[11px] text-muted hover:bg-[#eceef0]"
      onClick={onExpand}>展开显示（余 {hidden} 条）</button>}
    {!preview && rows.next && <button type="button" className="rounded px-2 py-1 text-[11px] text-muted hover:bg-[#eceef0]"
      disabled={rows.loading} onClick={() => void rows.loadMore()}>加载更多</button>}
  </section>;
}

function ProjectRow({ project, version, expanded, query, actions, target, onToggle, onMenu, menuOpen }: {
  project: ConversationProject;
  version: number;
  expanded: boolean;
  query: string;
  actions: DirectoryActions;
  target: { onDragOver: (event: DragEvent) => void; onDrop: (event: DragEvent) => void };
  onToggle: () => void;
  onMenu: (project: ConversationProject, point: MenuPoint, trigger: HTMLElement | null) => void;
  menuOpen: boolean;
}) {
  const projectButton = useRef<HTMLButtonElement>(null);
  const [showAll, setShowAll] = useState(false);
  const showing = expanded || Boolean(query);
  const titleQuery = query && !contains(project.name, query) ? query : '';
  const rows = usePagedResource<Conversation>(showing ? pagePath(project.id, titleQuery) : null, version, true);
  if (titleQuery && !rows.loading && !rows.next && !rows.error && !rows.data.some(chat => contains(chat.title, titleQuery))) return null;
  const Icon = showing ? FolderOpen : Folder;
  return <div className="min-w-0">
    <div className="group/project flex min-w-0 items-center gap-0.5 rounded-lg px-1.5 hover:bg-[#eceef0]" {...target}
      onContextMenu={event => {
        event.preventDefault();
        onMenu(project, { x: event.clientX, y: event.clientY }, projectButton.current);
      }}>
      <button ref={projectButton} type="button" className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1.5 text-left text-xs"
        aria-expanded={showing} aria-disabled={Boolean(query)} aria-label={project.name} title={project.name}
        onClick={() => { if (!query) onToggle(); }}
        onKeyDown={event => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            onMenu(project, { x: rect.left, y: rect.bottom + 3 }, event.currentTarget);
          }
        }}>
        <Icon size={14} strokeWidth={1.7} className="shrink-0 text-control" aria-hidden="true" />
        <span className="min-w-0 truncate font-medium">{project.name}</span>
        {project.pinned && <Pin size={12} strokeWidth={1.7} className="shrink-0 text-muted" aria-label="已置顶" />}
      </button>
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/project:opacity-100 group-focus-within/project:opacity-100 max-md:opacity-100">
        <Link className={directoryIconButton} aria-label="在项目中新建会话" title="在项目中新建会话"
          to={'/?draft=new&project=' + encodeURIComponent(project.id)} onClick={actions.onOpen}>
          <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
        </Link>
        <button type="button" className={directoryIconButton} aria-label={`项目“${project.name}”的操作`} title="项目菜单"
          aria-haspopup="menu" aria-expanded={menuOpen} onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            onMenu(project, { x: rect.left, y: rect.bottom + 3 }, event.currentTarget);
          }}>
          <MoreHorizontal size={14} strokeWidth={1.7} aria-hidden="true" />
        </button>
      </div>
    </div>
    {showing && <div className="ml-2.5 mt-0.5 border-l border-line pl-1.5">
      <ChatRows label={project.name + '内的会话'} rows={rows} actions={actions} query={titleQuery}
        preview={!showAll && !query} onExpand={() => setShowAll(true)} />
    </div>}
  </div>;
}

export function ConversationDirectory({ onOpen }: { onOpen?: () => void }) {
  const { version, refresh } = useWorkspace();
  const directory = useResource<{ items: ConversationProject[] }>(conversationProjectsPath, version);
  const projects = directory.data?.items ?? [];
  const [expanded, setExpanded] = useState(readExpansion);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveCount, setArchiveCount] = useState<{ version: number; total: number }>();
  const [editor, setEditor] = useState<{ project?: ConversationProject }>();
  const [removing, setRemoving] = useState<ConversationProject>();
  const [menu, setMenu] = useState<{ projectId: string; point: MenuPoint }>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const dragging = useRef<Conversation | null>(null);
  const currentProject = projects.find(project => project.id === menu?.projectId);
  const showRecent = expanded.recent || Boolean(query);
  const recentRows = usePagedResource<Conversation>(showRecent ? pagePath('unfiled', query) : null, version, true);
  const archivedRows = usePagedResource<Conversation>(archiveOpen ? pagePath(null, query, 'only') : null, version, true);

  useEffect(() => {
    function expandProject(projectId: string | null | undefined) {
      if (!projectId) return;
      setExpanded((previous) => {
        const current = readExpansion(previous);
        if (current.projects.includes(projectId)) return current;
        const next = { ...current, projects: [...current.projects, projectId] };
        try {
          localStorage.setItem(expansionKey, JSON.stringify(next));
        } catch {
          // 忽略本地存储受限错误。
        }
        return next;
      });
    }
    function handleRefresh(event: Event) {
      const detail = (event as CustomEvent<DirectoryRefreshDetail | undefined>).detail;
      if (detail?.projectId) {
        expandProject(detail.projectId);
      } else if (detail?.conversationId) {
        void api<{ conversation?: { project_id?: string | null } }>(
          `/api/conversations/${encodeURIComponent(detail.conversationId)}/snapshot`,
        ).then((snap) => expandProject(snap?.conversation?.project_id)).catch(() => {});
      }
      refresh();
    }
    window.addEventListener(DIRECTORY_REFRESH_EVENT, handleRefresh);
    return () => window.removeEventListener(DIRECTORY_REFRESH_EVENT, handleRefresh);
  }, [refresh]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 120);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (archivedRows.total !== undefined && !archivedRows.loading && !query) {
      setArchiveCount({ version, total: archivedRows.total });
    }
  }, [archivedRows.total, archivedRows.loading, query, version]);

  function saveExpansion(next: Expansion) {
    setExpanded(next);
    try {
      localStorage.setItem(expansionKey, JSON.stringify(next));
    } catch {
      // 无存储权限时保留内存状态。
    }
  }

  async function move(chat: Conversation, destination: string | null) {
    try {
      await moveConversation(chat, destination);
      setNotice('已移动会话');
    } finally {
      // 若归属已由另一个窗口改写，重新载入修订后才能继续操作。
      refresh();
    }
  }

  function target(destination: string | null) {
    return {
      onDragOver: (event: DragEvent) => {
        if (dragging.current && (dragging.current.project_id ?? null) !== destination) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        }
      },
      onDrop: (event: DragEvent) => {
        const chat = dragging.current;
        if (!chat || event.dataTransfer.getData('application/x-knowledgeops-conversation') !== chat.id) return;
        event.preventDefault();
        dragging.current = null;
        if ((chat.project_id ?? null) === destination) return;
        setError('');
        void move(chat, destination).catch(failure => setError(messageOf(failure)));
      },
    };
  }

  function openMenu(project: ConversationProject, point: MenuPoint, trigger: HTMLElement | null) {
    menuTrigger.current = trigger;
    setMenu({ projectId: project.id, point });
  }

  function closeMenu(restoreFocus = true) {
    setMenu(undefined);
    if (restoreFocus) menuTrigger.current?.focus({ preventScroll: true });
  }

  async function perform(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const archivedLabel = archiveCount?.version === version ? `已归档 (${archiveCount.total})` : '已归档';
  const actions: DirectoryActions = { projects, move, drag: chat => { dragging.current = chat; }, onOpen };

  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-1 px-2 text-[11px] font-medium text-muted">
        <span>项目</span>
        <div className="flex items-center gap-1">
          <button type="button" title="筛选项目或会话" aria-label="筛选项目或会话" aria-expanded={searchOpen}
            className={directoryIconButton}
            onClick={() => {
              setSearchOpen(!searchOpen);
              if (searchOpen) { setSearch(''); setQuery(''); }
            }}>
            <Search size={14} strokeWidth={1.7} aria-hidden="true" />
          </button>
          <button type="button" title="新建项目" aria-label="新建项目"
            className={directoryIconButton} onClick={() => { setError(''); setEditor({}); }}>
            <FolderPlus size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
          {!onOpen && <Link to="/conversations" className={directoryIconButton} aria-label="查看全部会话" title="查看全部会话">
            <List size={15} strokeWidth={1.7} aria-hidden="true" />
          </Link>}
        </div>
      </div>
      {searchOpen && <div className="mb-2 px-1">
        <input type="search" aria-label="筛选项目或会话" placeholder="筛选项目或会话…" maxLength={200} autoFocus
          className="px-2.5 py-1.5 text-xs" value={search} onChange={event => setSearch(event.target.value)} />
      </div>}
      <ErrorBox message={directory.error || (!removing && error || '')} />
      {directory.error && <Button className="button-quiet text-xs" onClick={refresh}>重新加载项目</Button>}
      {notice && <p className="mx-2 my-1 text-[11px] text-brand" role="status">{notice}</p>}
      <div className="space-y-0.5">
        {projects.map(project => <ProjectRow key={project.id} project={project} version={version} query={query}
          actions={actions} target={target(project.id)} onMenu={openMenu} menuOpen={menu?.projectId === project.id}
          expanded={expanded.projects.includes(project.id)}
          onToggle={() => {
            const current = readExpansion(expanded);
            const ids = current.projects.includes(project.id)
              ? current.projects.filter(id => id !== project.id) : [...current.projects, project.id];
            saveExpansion({ ...current, projects: ids });
          }} />)}
      </div>
      <div className="mt-2 border-t border-line pt-1.5" {...target(null)}>
        <button type="button" className={sectionButton} aria-expanded={showRecent}
          onClick={() => saveExpansion({ ...readExpansion(expanded), recent: !expanded.recent })}>
          <span>最近</span>
          <ChevronDown size={13} strokeWidth={1.7} aria-hidden="true" className={showRecent ? '' : '-rotate-90'} />
        </button>
        {showRecent && <ChatRows label="未分组" rows={recentRows} actions={actions} query={query} />}
      </div>
      <div className="mt-2 border-t border-line pt-1.5">
        <button type="button" className={sectionButton} aria-expanded={archiveOpen} onClick={() => setArchiveOpen(!archiveOpen)}>
          <span className="inline-flex items-center gap-1.5"><Archive size={14} strokeWidth={1.7} aria-hidden="true" />{archivedLabel}</span>
          <ChevronDown size={13} strokeWidth={1.7} aria-hidden="true" className={archiveOpen ? '' : '-rotate-90'} />
        </button>
        {archiveOpen && <ChatRows label="已归档会话" rows={archivedRows} actions={actions} query={query} />}
      </div>
      {menu && currentProject && <DirectoryMenu label="项目选项" point={menu.point} contained={Boolean(onOpen)} onClose={closeMenu} items={[
        { label: currentProject.pinned ? '取消置顶' : '置顶', icon: currentProject.pinned ? PinOff : Pin, shortcut: 'P', disabled: busy,
          action: () => void perform(async () => { await patchConversationProject(currentProject.id, { pinned: !currentProject.pinned }); }) },
        { label: '编辑', icon: Pencil, shortcut: 'E', disabled: busy, action: () => { setEditor({ project: currentProject }); setError(''); } },
        null,
        { label: '归档聊天', icon: Archive, shortcut: 'A', disabled: busy, action: () => void perform(async () => {
          const result = await archiveProjectConversations(currentProject.id);
          setNotice(`已归档 ${result.archived_count} 个会话，跳过 ${result.skipped_active_count} 个有进行中任务的会话。`);
        }) },
        null,
        { label: '移除项目', icon: X, danger: true, disabled: busy, action: () => { setRemoving(currentProject); setError(''); } },
      ]} />}
      {editor && <ConversationProjectDialog project={editor.project} onClose={() => setEditor(undefined)}
        onSaved={() => { setEditor(undefined); refresh(); }} />}
      {removing && <Dialog size="small" title="移除项目" busy={busy} onClose={() => { setRemoving(undefined); setError(''); }}>
        <p className="mb-3 text-sm">「{removing.name}」中的会话会移回「最近」。</p>
        <ErrorBox message={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" className="button-secondary" disabled={busy} onClick={() => { setRemoving(undefined); setError(''); }}>取消</Button>
          <Button type="button" variant="danger" disabled={busy} onClick={() => void perform(async () => {
            await send(conversationProjectPath(removing.id), undefined, 'DELETE');
            const current = readExpansion(expanded);
            saveExpansion({ ...current, projects: current.projects.filter(id => id !== removing.id) });
            setRemoving(undefined);
          })}>确认移除</Button>
        </div>
      </Dialog>}
    </div>
  );
}

