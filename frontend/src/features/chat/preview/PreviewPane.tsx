import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, FileText, PanelRightClose, X } from 'lucide-react';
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
  openEvidence: (id: string, label: string, trigger: HTMLAnchorElement) => void;
  openFile: (href: string, label: string, trigger: HTMLAnchorElement) => void;
};

export function PreviewPane({ tabs, active, narrow, activate, close, collapse, renderDomain, openEvidence, openFile, backLabel = '返回会话', embedded = false }: {
  tabs: PreviewTabSpec[];
  active: PreviewTabSpec;
  narrow: boolean;
  activate: (id: string) => void;
  close: (id: string) => void;
  collapse: () => void;
  renderDomain?: (spec: PreviewTabSpec, actions?: PreviewActions) => ReactNode;
  openEvidence?: (id: string, label: string, trigger: HTMLAnchorElement) => void;
  openFile?: (href: string, label: string, trigger: HTMLAnchorElement) => void;
  embedded?: boolean;
  backLabel?: string;
}) {
  const id = useId();
  const tablist = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const selected = tablist.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active.id, tabs.length]);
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
  const kind = previewLabels[active.kind];
  const panelId = `${id}-panel`;
  const tabId = (tab: PreviewTabSpec) => `${id}-${encodeURIComponent(tab.id)}`;
  return <section aria-label="资料查看器" className={`${embedded ? 'w-full' : 'chat-evidence-pane split-preview-pane'} flex min-h-0 min-w-0 flex-col border-line bg-white`}>
    <div className="flex shrink-0 items-center gap-1.5 border-b border-line bg-sidebar px-2.5 py-[7px]">
      {narrow && <Button variant="secondary" compact className="shrink-0 text-xs" onClick={collapse}>
        <ArrowLeft size={14} aria-hidden="true" /> {backLabel}
      </Button>}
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
      </div>
      {!narrow && !embedded && <Button variant="secondary" compact className="shrink-0" aria-label={active.kind === 'web_snapshot' ? '关闭' : '收起右侧分栏'} onClick={collapse}>
        <PanelRightClose size={15} aria-hidden="true" />{active.kind === 'web_snapshot' && '关闭'}
      </Button>}
    </div>
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-3.5 py-2">
      <StatusPill tone="success">{kind}</StatusPill>
      {active.kind !== 'web_snapshot' && <Link className="button button-secondary button-compact text-xs" to={active.fullUrl}>全屏打开 <ArrowUpRight size={13} aria-hidden="true" /></Link>}
    </div>
    <div key={active.id} id={panelId} role="tabpanel" aria-labelledby={tabId(active)} tabIndex={0}
      className="preview-body scrollbar-subtle min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain px-[18px] py-4 [overflow-wrap:anywhere]">
      {active.kind === 'web_snapshot' ? <WebSnapshotPreview endpoint={active.endpoint} /> : renderDomain?.(active, openEvidence && openFile ? { openEvidence, openFile } : undefined) ?? <GenericPreview spec={active} onOpenFile={openFile} onOpenEvidence={openEvidence} />}
    </div>
  </section>;
}
