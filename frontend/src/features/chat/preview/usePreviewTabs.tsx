import { useEffect, useRef, useState, type ReactNode } from 'react';
import { renderDomainPreview } from './DomainPreview';
import { PreviewPane, useNarrowChatPane } from './PreviewPane';
import { evidencePreview, filePreview, type PreviewTabSpec } from './spec';

type State = { entity: string; tabs: PreviewTabSpec[]; activeId?: string };

export function usePreviewTabs(entity: string) {
  const narrow = useNarrowChatPane();
  const [state, setState] = useState<State>({ entity, tabs: [] });
  const trigger = useRef<HTMLElement | null>(null);
  const focusFrame = useRef<number | null>(null);
  const cancelFocus = () => {
    if (focusFrame.current !== null) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = null;
    }
  };
  // 路由切换在本次渲染即返回空态（零旧态暴露），旧面板卸载时 useResource 会中止请求。
  const current = state.entity === entity ? state : { entity, tabs: [] };
  if (state.entity !== entity) {
    trigger.current = null;
    cancelFocus();
    setState({ entity, tabs: [] });
  }
  useEffect(() => () => {
    trigger.current = null;
    if (focusFrame.current !== null) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = null;
    }
  }, [entity]);
  const { tabs, activeId } = current;
  const active = tabs.find(tab => tab.id === activeId);
  function reset() {
    trigger.current = null;
    cancelFocus();
    setState({ entity, tabs: [] });
  }
  function collapse() {
    const target = trigger.current;
    reset();
    if (!target) return;
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      if (target.isConnected && !target.closest('[inert], .hidden, [hidden]')) {
        target.focus({ preventScroll: true });
      }
    });
  }
  function open(spec: PreviewTabSpec | undefined, from: HTMLElement) {
    if (!spec) return;
    cancelFocus();
    if (!from.closest('.split-preview-pane')) trigger.current = from;
    setState(prev => {
      const base = prev.entity === entity ? prev.tabs : [];
      return {
        entity,
        activeId: spec.id,
        tabs: base.some(t => t.id === spec.id) ? base : [...base, spec],
      };
    });
  }
  function close(id: string) {
    const next = tabs.filter(tab => tab.id !== id);
    if (!next.length) return collapse();
    setState({ entity, tabs: next, activeId: activeId === id ? next.at(-1)?.id : activeId });
  }
  return { tabs, active, activeId, narrow, close, collapse, reset,
    activate: (id: string) => setState(prev => ({ ...prev, activeId: id })),
    openEvidence: (id: string, label: string, from: HTMLElement) => open(evidencePreview(id, label), from),
    openFile: (href: string, label: string, from: HTMLElement) => open(filePreview(href, label), from),
  };
}

export function PreviewSplit({ preview, backLabel, children }: {
  preview: ReturnType<typeof usePreviewTabs>; backLabel: string; children: ReactNode;
}) {
  const { active, narrow } = preview;
  return <div className="object-split" data-split={Boolean(active)}>
    <div className="object-primary scrollbar-subtle" inert={Boolean(active && narrow)}>{children}</div>
    {active && <PreviewPane {...preview} active={active} backLabel={backLabel} renderDomain={renderDomainPreview} />}
  </div>;
}
