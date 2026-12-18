import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LayoutContext } from '../../../shared/ui/layoutPreferences';
import { Button } from '../../../shared/ui/Button';
import { notifyUnauthorized } from '../../../shared/auth/auth';
import {
  COMPANION_NAME_PREFIX, isValidCompanionMessage, postToCompanion, validCompanionTarget,
  type CompanionDirectory, type CompanionToHostMessage,
} from '../../../shared/companion/bridge';
import type { PreviewTabSpec } from './spec';

export type CompanionRefresh = { version: string; experimentEvent?: Record<string, unknown> };
export type CompanionActions = {
  refreshSignal?: CompanionRefresh;
  onRouteChanged: (id: string, path: string) => void;
  onChatRoute: (message: Extract<CompanionToHostMessage, { type: 'chat-route' }>) => void;
  onNavigateTop: (path: string) => void;
  onOpenPreview: (href: string, label: string, from: HTMLElement) => void;
  onWorkspaceChanged?: (directory?: CompanionDirectory) => void;
  catalog: () => void;
  escape: () => void;
};

function Skeleton() {
  const bar = 'rounded-md bg-line motion-safe:animate-pulse';
  return <div role="status" aria-label="正在加载工作台" className="absolute inset-0 flex flex-col gap-3.5 bg-white p-4">
    <div className={bar + ' h-5 w-[45%]'} /><div className={bar + ' h-3 w-[70%]'} />
    <div className="flex gap-3 border-b border-line pb-2">
      {[1,2,3].map(i => <div key={i} className={bar + ' h-3.5 w-[68px]'} />)}
    </div>
    <div className="grid gap-2.5 rounded-xl border border-line px-[13px] py-3">
      <div className={bar + ' h-3.5 w-[35%]'} /><div className={bar + ' h-[42px]'} /><div className={bar + ' h-[42px] w-[92%]'} />
    </div>
  </div>;
}

export function CompanionFrame({ spec, active, actions, panel }: {
  panel?: { id: string; 'aria-labelledby': string };
  spec: PreviewTabSpec; active: boolean; actions: CompanionActions;
}) {
  const layout = useContext(LayoutContext);
  const frame = useRef<HTMLIFrameElement>(null);
  const [token, setToken] = useState(() => crypto.randomUUID());
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // src 只在首开或显式重试时使用，切标签与路由回报都不能重载文档。
  const [src, setSrc] = useState(spec.endpoint);
  const { id, navigateRequest } = spec;
  const { refreshSignal } = actions;
  const sent = useRef({ sequence: 0, version: refreshSignal?.version, experimentEvent: refreshSignal?.experimentEvent });
  const latest = useRef(actions);
  const lastSequence = useRef(navigateRequest?.sequence);
  const reload = useCallback((target: string) => {
    sent.current.sequence = navigateRequest?.sequence ?? 0;
    setSrc(target);
    setToken(crypto.randomUUID());
    setState('loading');
  }, [navigateRequest]);
  useLayoutEffect(() => { latest.current = actions; });

  useEffect(() => {
    if (state !== 'loading') return;
    const el = frame.current;
    const fail = () => setState('failed');
    const timer = window.setTimeout(fail, 15000);
    el?.addEventListener('error', fail);
    return () => {
      el?.removeEventListener('error', fail);
      window.clearTimeout(timer);
    };
  }, [state, token]);

  useLayoutEffect(() => {
    let child: Document | null = null;
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 &&
        !child?.querySelector('dialog[open], [role="menu"]')) latest.current.escape();
    }
    function receive(event: MessageEvent) {
      const el = frame.current;
      if (!el?.contentWindow || !isValidCompanionMessage(event, el.contentWindow, id, token)) return;
      const msg = event.data;
      const callbacks = latest.current;
      switch (msg.type) {
        case 'ready':
          child = el.contentDocument;
          child?.addEventListener('keydown', escape);
          setState('ready');
          callbacks.onRouteChanged(id, msg.path);
          break;
        case 'route-changed': callbacks.onRouteChanged(id, msg.path); break;
        case 'chat-route': callbacks.onChatRoute(msg); break;
        case 'navigate-top': callbacks.onNavigateTop(msg.to); break;
        case 'open-preview': callbacks.onOpenPreview(msg.href, msg.label, el); break;
        case 'workspace-changed': callbacks.onWorkspaceChanged?.(msg.directory); break;
        case 'unauthorized': notifyUnauthorized(); break;
      }
    }
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      child?.removeEventListener('keydown', escape);
    };
  }, [id, token]);

  // 未 ready 时 props 就是单槽队列。相同目标也能由下一次显式点击重新定位。
  useEffect(() => {
    const changed = lastSequence.current !== navigateRequest?.sequence;
    lastSequence.current = navigateRequest?.sequence;
    if (state === 'failed' && navigateRequest && changed) {
      reload(navigateRequest.to);
      return;
    }
    const win = frame.current?.contentWindow;
    if (!win || state !== 'ready') return;
    if (navigateRequest && sent.current.sequence !== navigateRequest.sequence) {
      sent.current.sequence = navigateRequest.sequence;
      postToCompanion(win, { tabId: id, token, type: 'navigate', to: navigateRequest.to, replace: true });
    }
    if (refreshSignal && sent.current.version !== refreshSignal.version) {
      sent.current.version = refreshSignal.version;
      // 工作区版本和实验事件独立变化，普通刷新不能重放上一条实验通知。
      const experimentEvent = sent.current.experimentEvent !== refreshSignal.experimentEvent
        ? refreshSignal.experimentEvent : undefined;
      sent.current.experimentEvent = refreshSignal.experimentEvent;
      postToCompanion(win, { tabId: id, token, type: 'refresh', experimentEvent });
    }
  }, [state, id, token, navigateRequest, refreshSignal, reload]);

  return <div role="tabpanel" {...panel} hidden={!active} className="relative min-h-0 min-w-0 flex-1">
    <iframe key={token} ref={frame} name={COMPANION_NAME_PREFIX + id + ':' + token} title={spec.label}
      src={validCompanionTarget(src) ? src : undefined} inert={state !== 'ready'}
      className={'absolute inset-0 size-full border-0' + (layout?.dragging ? ' pointer-events-none' : '')} />
    {state === 'loading' && <Skeleton />}
    {state === 'failed' && <div className="absolute inset-0 overflow-auto bg-white p-4">
      <div role="alert" className="flex flex-col gap-2 rounded-xl border border-[#efd1c6] bg-[#fff1ec] px-4 py-3.5 text-[12.5px] text-[#8b3434]">
        <strong className="text-[13.5px]">无法加载该目标内容</strong>
        <p className="m-0">该研发任务或文档可能已被删除、归档，或网络连接暂时中断。左侧正在编辑的草稿与待发图片均不受影响。</p>
        <div className="flex flex-wrap gap-2">
          <Button compact variant="secondary" onClick={() => reload(spec.fullUrl)}>重试加载</Button>
          <Button compact variant="secondary" onClick={actions.catalog}>返回工作台目录</Button>
        </div>
      </div>
    </div>}
  </div>;
}
