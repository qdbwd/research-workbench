import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Outlet, useBlocker, useLocation, useNavigate, type Location } from 'react-router-dom';
import { DIRECTORY_REFRESH_EVENT, type DirectoryRefreshDetail, WorkspaceContext } from '../shared/state/workspace';
import { ChatFilePreview } from '../features/chat/preview/PreviewPane';
import { isExperimentEvent, publishExperiment } from '../features/research/experimentApi';
import {
  isCompanionAllowedPath, isValidHostMessage, parseCompanionWindowName, postToHost, normalizeBridgePath,
} from '../shared/companion/bridge';

function handOff({ pathname, search, hash }: Location) {
  if (/^\/login\/?$/i.test(pathname)) return postToHost({ type: 'unauthorized' });
  const to = normalizeBridgePath(pathname + search + hash);
  if (!to) return;
  const url = new URL(to, window.location.origin);
  const chat = /^\/chat\/([\w-]+)\/?$/.exec(pathname);
  if (chat) postToHost({ type: 'chat-route', conversationId: chat[1], search: url.search, hash: url.hash });
  else postToHost({ type: 'navigate-top', to });
}

function openFile(href: string, label: string) {
  const path = normalizeBridgePath(href);
  if (path) postToHost({ type: 'open-preview', href: path, label });
}

export function CompanionBridgeMount({ workspace }: { workspace: { version: number; refresh: () => void } }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { refresh } = workspace;
  const allowed = isCompanionAllowedPath(location.pathname);
  // 在路由提交前拦截，原地图、滚动、未保存的编辑和地址都保持原位。
  const blocker = useBlocker(({ nextLocation }) => !isCompanionAllowedPath(nextLocation.pathname));
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    handOff(blocker.location);
    blocker.reset();
  }, [blocker]);

  const changed = useCallback(() => {
    refresh();
    postToHost({ type: 'workspace-changed' });
  }, [refresh]);
  useEffect(() => {
    const identity = parseCompanionWindowName(window.name);
    if (!identity) return;
    function receive(event: MessageEvent) {
      if (!identity || !isValidHostMessage(event, identity.tabId, identity.token)) return;
      const msg = event.data;
      if (msg.type === 'navigate') void navigate(msg.to, { replace: msg.replace });
      else {
        // 父窗刷新只改本帧版本，不调用回传包装器。
        refresh();
        if (isExperimentEvent(msg.experimentEvent)) publishExperiment(msg.experimentEvent);
      }
    }
    function directoryChanged(event: Event) {
      const detail = (event as CustomEvent<DirectoryRefreshDetail>).detail;
      // 无详情代表整个目录失效。未分组会话的 projectId 为 null，跨帧时省略。
      postToHost({ type: 'workspace-changed', directory: {
        ...(detail?.conversationId != null && { conversationId: detail.conversationId }),
        ...(detail?.projectId != null && { projectId: detail.projectId }),
      } });
    }
    window.addEventListener('message', receive);
    window.addEventListener(DIRECTORY_REFRESH_EVENT, directoryChanged);
    return () => {
      window.removeEventListener('message', receive);
      window.removeEventListener(DIRECTORY_REFRESH_EVENT, directoryChanged);
    };
  }, [navigate, refresh]);

  const ready = useRef(false);
  useEffect(() => {
    if (!allowed) {
      handOff(location);
      void navigate('/research', { replace: true });
      return;
    }
    const path = normalizeBridgePath(location.pathname + location.search + location.hash);
    if (!path) return;
    if (!ready.current) postToHost({ type: 'ready', path });
    ready.current = true;
    postToHost({ type: 'route-changed', path });
  }, [location, allowed, navigate]);

  const value = useMemo(() => ({ version: workspace.version, refresh: changed }), [workspace.version, changed]);
  return <WorkspaceContext.Provider value={value}>
    <ChatFilePreview.Provider value={openFile}>
      <main className="main ml-0 min-w-0 px-4 py-4">
        <div className="main-content w-full max-w-none">{allowed && <Outlet />}</div>
      </main>
    </ChatFilePreview.Provider>
  </WorkspaceContext.Provider>;
}
