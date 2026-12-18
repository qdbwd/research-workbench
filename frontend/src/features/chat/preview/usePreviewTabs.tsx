import { PanelRightOpen, X } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { renderDomainPreview } from './DomainPreview';
import { ChatFilePreview, PreviewPane, useNarrowChatPane } from './PreviewPane';
import { filePreview, type PreviewTabSpec } from './spec';

type State = { entity: string; open: boolean; tabs: PreviewTabSpec[]; activeId?: string };

export function usePreviewTabs(entity: string) {
  const chatFile = useContext(ChatFilePreview);
  const narrow = useNarrowChatPane();
  const [state, setState] = useState<State>({ entity, open: false, tabs: [] });
  const restore = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const focusFrame = useRef<number | null>(null);
  const cancelFocus = () => {
    if (focusFrame.current !== null) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = null;
    }
  };
  // 路由切换在本次渲染即返回空态（零旧态暴露），旧面板卸载时 useResource 会中止请求。
  const current = state.entity === entity ? state : { entity, open: false, tabs: [] };
  if (state.entity !== entity) {
    trigger.current = null;
    cancelFocus();
    setState({ entity, open: false, tabs: [] });
  }
  useEffect(() => () => {
    trigger.current = null;
    if (focusFrame.current !== null) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = null;
    }
  }, [entity]);
  const { tabs, activeId } = current;
  const active = current.open ? tabs.find(tab => tab.id === activeId) : undefined;
  function reset() {
    trigger.current = null;
    cancelFocus();
    setState({ entity, open: false, tabs: [] });
  }
  function restoreFocus(reopening: boolean) {
    cancelFocus();
    const from = trigger.current;
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      const target = reopening && (!narrow || !from?.isConnected) ? restore.current : from;
      if (target?.isConnected && !target.closest('[inert], .hidden, [hidden]')) {
        target.focus({ preventScroll: true });
      }
    });
  }
  function collapse() {
    setState({ ...current, open: false });
    restoreFocus(true);
  }
  function reopen() {
    cancelFocus();
    if (tabs.length) setState({ ...current, open: true });
  }
  function closeAll() {
    restoreFocus(false);
    trigger.current = null;
    setState({ entity, open: false, tabs: [] });
  }
  function open(spec: PreviewTabSpec | undefined, from: HTMLElement) {
    if (!spec) return;
    if (chatFile) {
      // 实验裁判和产物由按钮直接打开；跨帧只传可校验的地址，不传正文。
      const href = spec.kind === 'experiment_verifier' ? spec.endpoint.replace(/^\/api\/research-tasks\//, '/research/') + '/verifier' : spec.fullUrl;
      chatFile(href, spec.label, from);
      return;
    }
    cancelFocus();
    if (!from.closest('.split-preview-pane')) trigger.current = from;
    setState(prev => {
      const base = prev.entity === entity ? prev.tabs : [];
      return {
        entity, open: true,
        activeId: spec.id,
        tabs: base.some(t => t.id === spec.id) ? base.map(t=>t.id===spec.id?spec:t) : [...base, spec],
      };
    });
  }
  // 内容变更只刷新已有标签，不重开折叠栏、不改变焦点、不找回已关闭的标签。
  function replaceTab(spec: PreviewTabSpec) {
    setState(prev => prev.entity !== entity || !prev.tabs.some(t => t.id === spec.id) ? prev : {
      ...prev, tabs: prev.tabs.map(t => t.id === spec.id ? spec : t),
    });
  }
  function close(id: string) {
    const next = tabs.filter(tab => tab.id !== id);
    if (!next.length) return closeAll();
    setState({ entity, open: current.open, tabs: next, activeId: activeId === id ? next.at(-1)?.id : activeId });
  }
  return { openSpec: open, replaceTab, tabs, active, activeId, narrow, close, collapse, reset, reopen, closeAll, restore, open: current.open,
    activate: (id: string) => setState(prev => ({ ...prev, activeId: id })),
    openFile: (href: string, label: string, from: HTMLElement) =>
      chatFile ? chatFile(href, label, from) : open(filePreview(href, label), from),
  };
}

export function PreviewSplit({ preview, backLabel, children }: {
  preview: ReturnType<typeof usePreviewTabs>; backLabel: string; children: ReactNode;
}) {
  const { active, narrow } = preview;
  return <div className="object-split" data-split={Boolean(active)}>
    <div className="object-primary scrollbar-subtle" inert={Boolean(active && narrow)}>
      {!preview.open && preview.tabs.length > 0 && <div className="split-reopen sticky top-0 z-20 flex justify-end bg-white/95 px-5 pt-2 pb-1.5 backdrop-blur-sm max-md:px-3">
        <div className="inline-flex items-center rounded-full border border-line bg-white shadow-xs">
          <button type="button" ref={preview.restore} onClick={preview.reopen} aria-label={`展开资料栏 (${preview.tabs.length})`}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-l-full px-2.5 text-xs font-medium text-control hover:bg-[#eef5f2] hover:text-brand">
            <PanelRightOpen size={14} />展开资料栏<span className="count-pill">{preview.tabs.length}</span>
          </button>
          <button type="button" aria-label="关闭全部标签" title="关闭全部标签" onClick={preview.closeAll}
            className="grid h-7 w-[26px] cursor-pointer place-items-center rounded-r-full border-l border-line text-muted hover:bg-[#f3f4f6] hover:text-ink"><X size={13} /></button>
        </div>
      </div>}
      {children}
    </div>
    {active && <PreviewPane {...preview} active={active} backLabel={backLabel} renderDomain={renderDomainPreview} />}
  </div>;
}
