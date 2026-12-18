import { LayoutContext } from '../../../shared/ui/layoutPreferences';
import { ResizeHandle } from '../../../shared/ui/ResizeHandle';
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, FileText, FolderOpen, PanelRightClose, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '../../../shared/ui/Button';
import { StatusPill } from '../../../shared/ui/StatusPill';
import { WebSnapshotPreview } from './WebSnapshotPreview';
import { GenericPreview } from './GenericPreview';
import { previewLabels, type PreviewTabSpec } from './spec';

export function useNarrowChatPane() {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.('(width < 64rem)').matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.('(width < 64rem)');
    if (!media) return;
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

export type PreviewActions = {
  openFile: (href: string, label: string, trigger: HTMLAnchorElement) => void;
};

// 嵌入聊天的研究地图共用会话资料栏，避免同一窗口出现两条右分隔柄。
export const ChatFilePreview = createContext<((href: string, label: string, from: HTMLElement) => void) | null>(null);

export function PreviewPane({ tabs, active, narrow, activate, close, collapse, renderDomain, openFile, backLabel = '返回会话', catalog, toggleCatalog, embedded = false }: {
  tabs: PreviewTabSpec[];
  active?: PreviewTabSpec;
  catalog?: ReactNode;
  toggleCatalog?: () => void;
  narrow: boolean;
  activate: (id: string) => void;
  close: (id: string) => void;
  collapse: () => void;
  renderDomain?: (spec: PreviewTabSpec, actions?: PreviewActions) => ReactNode;
  openFile?: (href: string, label: string, trigger: HTMLAnchorElement) => void;
  embedded?: boolean;
  backLabel?: string;
}) {
  const layout = useContext(LayoutContext);
  const id = useId();
  const tablist = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const selected = tablist.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active?.id, tabs.length, narrow]);
  useEffect(() => {
    if (!narrow) return;
    function escape(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [role="menu"]')) return;
      event.preventDefault();
      collapse();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [narrow, collapse]);
  const kind = active && previewLabels[active.kind];
  const panelId = `${id}-panel`;
  const tabId = (tab: PreviewTabSpec) => `${id}-${encodeURIComponent(tab.id)}`;
  return <>
    {!embedded && !narrow && <ResizeHandle side="right" />}
    <section ref={embedded ? undefined : layout?.setPane} aria-label="资料查看器" className={`${embedded ? 'w-full' : 'chat-evidence-pane split-preview-pane'} flex min-h-0 min-w-0 flex-col border-line bg-white`}>
    <div className="flex min-h-[45px] shrink-0 items-center gap-1.5 border-b border-line bg-sidebar px-2.5 py-[7px]">
      {narrow && <Button variant="secondary" compact className="shrink-0 text-xs" onClick={collapse}>
        <ArrowLeft size={14} aria-hidden="true" /> {backLabel}
      </Button>}
      {!active ? <div className="min-w-0 flex-1 truncate text-[13px] font-semibold">{tabs.length ? '选择资料打开预览' : '会话资料'}</div> :
      <div ref={tablist} role="tablist" aria-label="打开的资料" className="scrollbar-subtle flex min-w-0 flex-1 gap-1 overflow-x-auto py-px"
        onKeyDown={(event) => {
          if ((event.target as HTMLElement).getAttribute('role') !== 'tab') return;
          const index = tabs.findIndex((tab) => tab.id === active.id);
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
            : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
          if (next === null) return;
          event.preventDefault();
          activate(tabs[next].id);
        }}>
        {tabs.map((tab) => <div key={tab.id} data-active={active.id === tab.id}
          className="flex max-w-[185px] shrink-0 items-center gap-0.5 rounded-lg border border-transparent data-[active=true]:border-[#cde0d8] data-[active=true]:bg-[#eef5f2] data-[active=true]:text-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-[#b7d4c9]">
          <button type="button" role="tab" id={tabId(tab)} aria-controls={panelId} aria-selected={active.id === tab.id}
            tabIndex={active.id === tab.id ? 0 : -1} title={tab.label} onClick={() => activate(tab.id)}
            className="flex min-w-0 max-w-[158px] cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-transparent py-1.5 pr-1 pl-2 text-xs focus-visible:outline-none aria-selected:font-semibold">
            <FileText size={14} className="shrink-0" aria-hidden="true" /><span className="truncate">{tab.label}</span>
          </button>
          <button type="button" tabIndex={active.id === tab.id ? 0 : -1} aria-label={`关闭 ${tab.label}`}
            className="mr-[3px] grid size-5 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted hover:bg-sidebar focus-visible:outline-none"
            onClick={() => close(tab.id)}><X size={13} aria-hidden="true" /></button>
        </div>)}
      </div>}
      {toggleCatalog && tabs.length > 0 && <button type="button" aria-label="选择本会话资料打开预览" title="选择本会话资料"
        className="inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-control hover:bg-[#eceef0] aria-pressed:bg-[#eef5f2] aria-pressed:text-brand"
        aria-pressed={!active} onClick={toggleCatalog}><FolderOpen size={14} />选资料</button>}
      {!narrow && !embedded && !toggleCatalog && <Button variant="secondary" compact className="shrink-0" aria-label="收起右侧分栏" title="收起右侧分栏" onClick={collapse}>
        <PanelRightClose size={15} aria-hidden="true" />
      </Button>}
    </div>
    {!active ? catalog : <>
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-3.5 py-2">
      <StatusPill tone="success">{kind}</StatusPill>
      {active.kind === 'experiment_artifact' && <a className="button button-secondary button-compact text-xs" href={active.endpoint} download={active.label}>下载</a>}
      {active.fullUrl && !active.fullUrl.startsWith('/api/') && active.kind !== 'web_snapshot' && active.kind !== 'experiment_artifact' && <Link className="button button-secondary button-compact text-xs" to={active.fullUrl}>全屏打开 <ArrowUpRight size={13} aria-hidden="true" /></Link>}
    </div>
    <div key={active.id} id={panelId} role="tabpanel" aria-labelledby={tabId(active)} tabIndex={0}
      className="preview-body scrollbar-subtle min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain px-[18px] py-4 [overflow-wrap:anywhere]">
      {active.kind === 'web_snapshot' ? <WebSnapshotPreview endpoint={active.endpoint} /> : renderDomain?.(active, openFile ? { openFile } : undefined) ?? <GenericPreview spec={active} onOpenFile={openFile} />}
    </div>
    </>}
  </section></>;
}
