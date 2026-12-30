import { isCompanionWindow } from '../shared/companion/bridge';
import { CompanionBridgeMount } from './CompanionBridgeMount';
import { LayoutContext, useWorkspaceLayout } from '../shared/ui/layoutPreferences';
import { ResizeHandle } from '../shared/ui/ResizeHandle';
import {AuthProvider, AccountBar, LogoutConfirmation} from './AuthProvider'
import {LoginPage} from '../features/auth/LoginPage'
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  createBrowserRouter,
  createRoutesFromElements,
  Link,
  NavLink,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
  useLocation,
  useOutletContext,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { BookOpen, Brain, Compass, PanelLeftClose, PanelLeftOpen, Files, FlaskConical, GraduationCap, List, Plus, Search, Settings, SlidersHorizontal } from 'lucide-react';
import { useResource } from '../shared/api/api';
import { ChatPage } from '../features/chat/ChatPage';
import { BackgroundDeletions } from '../features/chat/BackgroundDeletions';
import { ConversationDirectory } from '../features/chat/ConversationDirectory';
import { ConversationSearchDialog } from '../features/chat/ConversationSearchDialog';
import { ArticlePage, KnowledgePage } from '../features/knowledge/KnowledgePage';
import { ChangesPage, ChangePage } from '../features/changes/ChangesPage';
import { SourcesPage, SourcePage } from '../features/sources/SourcesPage';
import { ScriptReaderPage } from '../features/chat/preview/ScriptReaderPage';
import { WorkspaceFilePage } from '../features/sources/WorkspaceFilePage';
import { RunPage, RunArtifactPage } from '../features/runs/RunsPage';
import { PreferencesPage } from '../features/memory/PreferencesPage';
import { LearningPage } from '../features/learning/LearningPage';
import { MCPPage } from '../features/mcp/MCPPage';
import { SubagentsPage } from '../features/subagents/SubagentsPage';
import { SubagentEditorPage } from '../features/subagents/SubagentEditorPage';
import { ToolsPage } from '../features/tools/ToolsPage';
import { RetrievalPage } from '../features/tools/RetrievalPage';
import { ApplicationActivity } from '../features/activity/ApplicationActivity';
import { SkillsPage } from '../features/skills/SkillsPage';
import { SystemPage } from '../features/system/SystemPage';
import { ResearchList, ResearchPage } from '../features/research/ResearchPage';
import { ResearchExcerptPage } from '../features/research/ResearchExcerptPage';
import { ErrorBox } from '../shared/ui/components';
import { Button } from '../shared/ui/Button';
import { Dialog } from '../shared/ui/Dialog';
import { WorkspaceContext } from '../shared/state/workspace';

const navigationStyle =
  'flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink hover:bg-[#eceef0] hover:no-underline [&.active]:bg-[#e6f0ec] [&.active]:font-medium [&.active]:text-brand max-md:gap-1.5 max-md:px-2 max-md:text-xs [&>svg]:shrink-0';

function WorkspaceLayout() {
  return isCompanionWindow() ? <CompanionShell /> : <FullWorkspaceLayout />;
}

function CompanionShell() {
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  return <CompanionBridgeMount workspace={{ version, refresh }} />;
}

function FullWorkspaceLayout() {
  const layout = useWorkspaceLayout();
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const [searchOpen, setSearchOpen] = useState(false);
  const linkedSearch = params.get('search') === '1';
  function closeSearch() {
    setSearchOpen(false);
    if (linkedSearch) {
      const next = new URLSearchParams(params);
      next.delete('search');
      setParams(next, { replace: true });
    }
  }
  const [drawer, showDrawer] = useState(false);
  const menuTrigger=useRef<HTMLButtonElement>(null);
  const logoutFromMenu=useRef(false);
  const [logout, showLogout] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const configuringAgent = /^\/(tools|skills|mcp|subagents|retrieval)(\/|$)/.test(pathname);
  const viewingMemories = /^\/(memories|preferences)(\/|$)/.test(pathname);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  const workspace = useMemo(() => ({ version, refresh }), [version, refresh]);
  const settings = useResource<{ model: string; model_calls_enabled: boolean }>(
    '/api/settings',
    version,
  );
  const closeOnNavigation = (event: React.MouseEvent<HTMLElement>) => {
    if ((event.target as Element).closest('a')) showDrawer(false);
  };
  const mainNavigation = (<nav
              onClick={closeOnNavigation} aria-label="主要功能"
              className="grid gap-0.5 max-md:[&_a]:min-h-9"
            >
              <NavLink className={navigationStyle} to="/research">
                <FlaskConical size={18} aria-hidden="true" />
                研发工作台
              </NavLink>
              <NavLink className={navigationStyle} to="/knowledge">
                <BookOpen size={18} />
                知识库
              </NavLink>
              <NavLink className={navigationStyle} to="/sources">
                <Files size={18} />
                材料与来源
              </NavLink>
              <Link
                className={navigationStyle + (viewingMemories ? ' active' : '')}
                to="/memories"
                aria-current={viewingMemories ? 'page' : undefined}
              >
                <Brain size={18} aria-hidden="true" />
                记忆与进化
              </Link>
              <NavLink className={navigationStyle} to="/learning">
                <GraduationCap size={18} />
                学习与整理
              </NavLink>
            </nav>);
  const managementNavigation = (<nav className="mt-auto grid gap-0.5 border-t border-line pt-2 max-md:mt-4 max-md:[&_a]:min-h-9" onClick={closeOnNavigation} aria-label="管理">
              <Link className={navigationStyle + (configuringAgent ? ' active' : '')} to="/tools"
                aria-current={configuringAgent ? 'true' : undefined}>
                <SlidersHorizontal size={18} /> 智能体设置
              </Link>
              <NavLink className={navigationStyle} to="/system">
                <Settings size={18} />
                系统与维护
              </NavLink>
            </nav>);
  return (
    <WorkspaceContext.Provider value={workspace}>
      <ApplicationActivity version={version}>
      <BackgroundDeletions>
        <LayoutContext.Provider value={layout}>
        <div style={layout.style} data-collapsed={layout.collapsed} className="app-shell flex min-h-screen max-md:block has-[.chat-page]:h-dvh has-[.chat-page]:overflow-hidden max-md:has-[.chat-page]:flex max-md:has-[.chat-page]:flex-col">
          {layout.collapsed && <button type="button" ref={layout.toggle} inert={layout.overlay}
            className="sidebar-toggle fixed top-2 left-3 z-[35] border border-line bg-white shadow-sm"
            aria-label="展开左侧导航栏" title="展开侧栏" onClick={layout.toggleSidebar}>
            <PanelLeftOpen size={16} />
          </button>}
          <aside inert={layout.collapsed || layout.overlay} className="sidebar fixed inset-y-0 left-0 flex w-[var(--sidebar-width)] shrink-0 flex-col gap-4 overflow-y-auto border-r border-line bg-sidebar px-3 pt-5 pb-4 text-ink max-md:static max-md:h-[54px] max-md:w-auto max-md:flex-row max-md:items-center max-md:justify-between max-md:gap-1 max-md:border-r-0 max-md:border-b max-md:px-2.5 max-md:py-0">
            <div className="flex min-w-0 items-center justify-between gap-1">
            {!layout.desktop && <Button type="button" variant="secondary" className="size-9 shrink-0 p-0" aria-label="展开导航菜单" ref={menuTrigger} onClick={() => showDrawer(true)}><PanelLeftOpen size={17} /></Button>}
            <Link
              className="brand mx-1 max-md:mx-0 max-md:gap-1.5 max-md:text-[14.5px] flex min-w-0 items-center gap-2.5 text-lg font-semibold text-ink hover:no-underline"
              to="/"
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-brand text-white max-md:size-7">
                <Compass size={20} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <span className="block truncate">研发助手</span>
                <small className="block truncate text-[11px] font-normal text-control max-md:hidden">
                  技术调研与知识管理
                </small>
              </div>
            </Link>
            {layout.desktop && !layout.collapsed && <button type="button" ref={layout.toggle}
              className="sidebar-toggle" aria-label="收起左侧导航栏" title="收起侧栏" onClick={layout.toggleSidebar}>
              <PanelLeftClose size={16} />
            </button>}
            </div>
            <div className="flex min-w-0 items-center gap-1.5">
              <Link className="new-chat button button-secondary min-w-0 flex-1 justify-start whitespace-nowrap max-md:min-h-9 max-md:px-2.5 max-md:text-xs" to="/?draft=new">
                <Plus size={layout.desktop ? 17 : 14} /> 新对话
              </Link>
              <Button type="button" variant="secondary" aria-label="搜索全部会话" title="搜索全部会话"
                className="size-9 shrink-0 p-0 max-md:min-h-9" onClick={() => setSearchOpen(true)}>
                <Search size={16} aria-hidden="true" />
              </Button>
              {!layout.desktop && <Button variant="secondary" type="button" className="size-9 shrink-0 p-0" aria-label="最近对话" onClick={() => setShowRecent(true)}><List size={16} /></Button>}
            </div>
            {layout.desktop && mainNavigation}
            <section className="recent min-w-0 shrink-0 border-t border-line pt-2 max-md:hidden" aria-label="最近对话">
              <ConversationDirectory />
            </section>
            {layout.desktop && managementNavigation}
            {layout.desktop && <AccountBar onLogoutRequest={() => {logoutFromMenu.current=false;showLogout(true);}} />}
            {showRecent && !linkedSearch && <Dialog title="最近对话" onClose={() => setShowRecent(false)}
              footer={<Button variant="secondary" className="max-md:min-h-9" onClick={() => {
                setShowRecent(false);
                setSearchOpen(true);
              }}>搜索全部会话</Button>}>
              <div className="mobile-conversations">
                <ConversationDirectory onOpen={() => setShowRecent(false)} />
              </div>
            </Dialog>}
          </aside>
          {drawer && !layout.desktop && <Dialog placement="side-left" title="导航菜单" onClose={() => showDrawer(false)} returnFocusRef={menuTrigger}>
            <div className="flex min-h-full flex-col">
              <div className="text-xs font-semibold text-muted">主要功能</div>{mainNavigation}{managementNavigation}
              <AccountBar className="mt-auto" onLogoutRequest={() => {logoutFromMenu.current=true;showDrawer(false);showLogout(true);}} />
            </div>
          </Dialog>}
          {logout && <LogoutConfirmation onClose={() => showLogout(false)} returnFocusRef={logoutFromMenu.current?menuTrigger:undefined} />}
          {(searchOpen || linkedSearch) && <ConversationSearchDialog onClose={closeSearch} />}
          {!layout.overlay && <ResizeHandle side="left" />}
          <main className="main ml-[var(--sidebar-effective-width)] min-w-0 flex-1 px-11 pt-[35px] pb-[42px] max-lg:p-7 max-md:ml-0 max-md:px-4 max-md:py-6 has-[.chat-page]:flex has-[.chat-page]:min-h-0 has-[.chat-page]:flex-col has-[.chat-page]:px-0 has-[.chat-page]:pt-0 has-[.chat-page]:pb-0 max-md:has-[.chat-page]:pb-[env(safe-area-inset-bottom)]">
            <div className="main-content mx-auto w-full max-w-[1160px] has-[.chat-page]:flex has-[.chat-page]:min-h-0 has-[.chat-page]:max-w-none has-[.chat-page]:flex-1 has-[.chat-page]:flex-col">
              <ErrorBox message={settings.error} />
              <Outlet context={settings.data} />
            </div>
          </main>
        </div>
        </LayoutContext.Provider>
      </BackgroundDeletions>
      </ApplicationActivity>
    </WorkspaceContext.Provider>
  );
}

type ChatSettings = { model: string; model_calls_enabled: boolean } | null;
function LegacyRunsRedirect({ diagnostics = false }: { diagnostics?: boolean }) {
  const { runId } = useParams();
  const { search, hash, state } = useLocation();
  const next = new URLSearchParams({ tab: diagnostics ? 'diagnostics' : 'runs' });
  new URLSearchParams(search).forEach((value, key) => {
    if (key !== 'tab') next.append(key, value);
  });
  const path = diagnostics ? '/runs/' + encodeURIComponent(runId!) : '/system';
  return <Navigate to={path + '?' + next + hash} state={state} replace />;
}
function LegacyLearningRedirect() {
  const [params] = useSearchParams();
  const task = params.get('task_id');
  const path = task ? '/learning/' + encodeURIComponent(task) : '/learning';
  return <Navigate to={path + '?tab=profiles'} replace />;
}
function LegacyPreferencesRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={'/memories' + search + hash} replace />;
}
function LegacyReviewRedirect() {
  const { changesetId } = useParams();
  return <Navigate to={`/knowledge/reviews/${changesetId}`} replace />;
}
function ConfiguredChatPage() {
  const settings = useOutletContext<ChatSettings>();
  return <ChatPage model={settings?.model} modelEnabled={settings?.model_calls_enabled} />;
}

// 使用现有 React Router 的数据路由提供官方导航拦截；依然是浏览器内的 SPA。
export default function App() {
  const [router] = useState(() =>
    createBrowserRouter(
      createRoutesFromElements(
        <Route element={<AuthProvider />}>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<WorkspaceLayout />}>
          <Route path="/" element={<ConfiguredChatPage />} />
          <Route path="/conversations" element={<Navigate to="/?search=1" replace />} />
          <Route path="/chat/:conversationId" element={<ConfiguredChatPage />} />
          <Route path="/chat/:conversationId/deletion" element={<Navigate to="/" replace />} />
          <Route path="/research" element={<ResearchList />} />
          <Route path="/research/:taskId" element={<ResearchPage />} />
          <Route path="/research/:taskId/map" element={<ResearchPage defaultTab="map" />} />
          <Route path="/research/:taskId/experiments" element={<ResearchPage defaultTab="experiments" />} />
          <Route path="/research/:taskId/experiments/:attemptId/script" element={<ScriptReaderPage />} />
          <Route path="/research/:taskId/experiment-series/:seriesId/verifier" element={<ScriptReaderPage />} />
          <Route path="/research/:taskId/evidence/:evidenceId" element={<ResearchExcerptPage />} />
          <Route path="/research/:taskId/branches/:branchId/revisions/:revisionId" element={<ResearchPage />} />
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/knowledge/:documentId" element={<ArticlePage />} />
          <Route path="/sources" element={<SourcesPage />} />
          <Route path="/files" element={<WorkspaceFilePage />} />
          <Route path="/workspace" element={<WorkspaceFilePage />} />
          <Route path="/deliveries/:deliveryId" element={<WorkspaceFilePage />} />
          <Route path="/sources/:sourceId" element={<SourcePage />} />
          <Route path="/knowledge/reviews" element={<ChangesPage />} />
          <Route path="/knowledge/reviews/:changesetId" element={<ChangePage />} />
          <Route path="/changes" element={<Navigate to="/knowledge/reviews" replace />} />
          <Route path="/changes/:changesetId" element={<LegacyReviewRedirect />} />
          <Route path="/runs" element={<LegacyRunsRedirect />} />
          <Route path="/runs/:runId" element={<RunPage />} />
          <Route path="/runs/:runId/diagnostics" element={<LegacyRunsRedirect diagnostics />} />
          <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
          <Route path="/preferences" element={<LegacyPreferencesRedirect />} />
          <Route path="/memories" element={<PreferencesPage />} />
          <Route path="/learning" element={<LearningPage />} />
          <Route path="/learning/:taskId" element={<LearningPage />} />
          <Route path="/learning-profiles" element={<LegacyLearningRedirect />} />
          <Route path="/mcp" element={<MCPPage />} />
          <Route path="/subagents" element={<SubagentsPage />} />
          <Route path="/subagents/new" element={<SubagentEditorPage />} />
          <Route path="/subagents/:definitionId/edit" element={<SubagentEditorPage />} />
          <Route path="/tools" element={<ToolsPage />} />
          <Route path="/retrieval" element={<RetrievalPage />} />
          <Route path="/skills" element={<SkillsPage />} />
          <Route path="/tools/groups" element={<Navigate to="/tools?panel=groups" replace />} />
          <Route path="/system" element={<SystemPage />} />
          <Route
            path="*"
            element={
              <p>
                页面不存在。<Link to="/">返回工作台</Link>
              </p>
            }
          />
        </Route>
        </Route>,
      ),
    ),
  );
  return <RouterProvider router={router} />;
}
