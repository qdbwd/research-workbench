import { createContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

export const layoutKey = 'research-workbench.layout.v1';
export const defaults = { sidebarCollapsed: false, preferredSidebarWidth: 256, preferredPreviewWidth: 460 };
type Preferences = typeof defaults;
export type Side = 'left' | 'right';
export const MIN_SIDEBAR = 200, MIN_MAIN = 380, MIN_PREVIEW = 320;
const DESKTOP_MEDIA = '(width >= 760px)';
const NARROW_PANE_MEDIA = '(width < 64rem)';

function queryMatch(query: string, fallback: () => boolean) {
  const media = window.matchMedia?.(query);
  return media ? media.matches : fallback();
}

export function readPreferences(): Preferences {
  try {
    const data = JSON.parse(localStorage.getItem(layoutKey) ?? '{}');
    const width = (value: unknown, min: number, fallback: number) =>
      typeof value === 'number' && Number.isFinite(value) && value >= min ? Math.round(value) : fallback;
    return {
      sidebarCollapsed: data.sidebarCollapsed === true,
      preferredSidebarWidth: width(data.preferredSidebarWidth, MIN_SIDEBAR, defaults.preferredSidebarWidth),
      preferredPreviewWidth: width(data.preferredPreviewWidth, MIN_PREVIEW, defaults.preferredPreviewWidth),
    };
  } catch { return defaults; }
}

// 窗口变化只派生显示宽度，先让资料栏让出空间。
export function computeEffectiveWidths(total: number, leftActive: boolean, rightActive: boolean, prefs: Preferences) {
  const space = total - MIN_MAIN;
  const left = leftActive ? Math.max(MIN_SIDEBAR, Math.min(prefs.preferredSidebarWidth, space - (rightActive ? MIN_PREVIEW : 0))) : 0;
  const right = rightActive ? Math.max(MIN_PREVIEW, Math.min(prefs.preferredPreviewWidth, space - left)) : 0;
  return { left, right, leftMaxDynamic: Math.max(MIN_SIDEBAR, space - right), rightMaxDynamic: Math.max(MIN_PREVIEW, space - left) };
}

// 只在主动调宽时锁住被压缩的对侧，防止回拉时对侧吃掉刚释放的空间。
export function lockOppositeCompressedPreference(side: Side, prefs: Preferences, { left, right }: ReturnType<typeof computeEffectiveWidths>) {
  if (side === 'left' && right && right < prefs.preferredPreviewWidth) return { ...prefs, preferredPreviewWidth: right };
  if (side === 'right' && left && left < prefs.preferredSidebarWidth) return { ...prefs, preferredSidebarWidth: left };
  return prefs;
}

export function useWorkspaceLayout() {
  const [prefs, setPrefs] = useState(readPreferences);
  const [viewport, setViewport] = useState(() => document.documentElement.clientWidth || window.innerWidth);
  const [desktop, setDesktop] = useState(() => queryMatch(DESKTOP_MEDIA, () => window.innerWidth >= 760));
  const [narrow, setNarrow] = useState(() => queryMatch(NARROW_PANE_MEDIA, () => window.innerWidth < 1024));
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [inset, setInset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const collapsed = desktop && prefs.sidebarCollapsed;
  const overlay = !!pane && narrow;
  const widths = computeEffectiveWidths(viewport - (pane && !overlay ? inset : 0), desktop && !collapsed, !!pane && !overlay, prefs);
  const toggle = useRef<HTMLButtonElement>(null);
  const transfer = useRef(false);
  useLayoutEffect(() => {
    if (transfer.current) toggle.current?.focus({ preventScroll: true });
    transfer.current = false;
  }, [collapsed]);
  // 断点严格复用 matchMedia（与 CSS @media 同源，避免滚动条导致错位）；像素宽度仍按 clientWidth 扣除滚动条。
  useLayoutEffect(() => {
    const updateViewport = () => setViewport(document.documentElement.clientWidth || window.innerWidth);
    const desktopMedia = window.matchMedia?.(DESKTOP_MEDIA);
    const narrowMedia = window.matchMedia?.(NARROW_PANE_MEDIA);
    const updateBreakpoints = () => {
      setDesktop(desktopMedia ? desktopMedia.matches : window.innerWidth >= 760);
      setNarrow(narrowMedia ? narrowMedia.matches : window.innerWidth < 1024);
    };
    const onResize = () => {
      updateViewport();
      updateBreakpoints();
    };
    onResize();
    window.addEventListener('resize', onResize);
    desktopMedia?.addEventListener('change', updateBreakpoints);
    narrowMedia?.addEventListener('change', updateBreakpoints);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateViewport) : null;
    observer?.observe(document.documentElement);
    return () => {
      window.removeEventListener('resize', onResize);
      desktopMedia?.removeEventListener('change', updateBreakpoints);
      narrowMedia?.removeEventListener('change', updateBreakpoints);
      observer?.disconnect();
    };
  }, []);
  // 嵌套业务页可能有额外内边距，按实际分栏容器扣除，避免把它算入阅读宽度。
  useLayoutEffect(() => {
    const split = pane?.parentElement;
    if (!split || overlay || typeof ResizeObserver === 'undefined') {
      setInset(0);
      return;
    }
    const main = split.closest('main');
    const update = () => {
      const container = split.closest('main');
      setInset(container ? Math.max(0, container.clientWidth - split.clientWidth) : 0);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(split);
    if (main) observer.observe(main);
    return () => observer.disconnect();
  }, [pane, overlay, collapsed]);
  // 拖拽期间跳过每帧落盘，松手、键盘微调、双击复位与侧栏收起均可靠持久化。
  useEffect(() => {
    if (dragging) return;
    try { localStorage.setItem(layoutKey, JSON.stringify(prefs)); } catch { /* 隐私模式只保存到当前页面。 */ }
  }, [prefs, dragging]);

  const style = {
    '--sidebar-width': (widths.left || prefs.preferredSidebarWidth) + 'px',
    '--sidebar-effective-width': widths.left + 'px',
    '--preview-width': (widths.right || prefs.preferredPreviewWidth) + 'px',
  } as CSSProperties;
  return {
    widths, style, desktop, collapsed, overlay, toggle, setPane, dragging, setDragging,
    toggleSidebar() {
      transfer.current = true;
      setPrefs(prev => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }));
    },
    lock(side: Side) { setPrefs(prev => lockOppositeCompressedPreference(side, prev, widths)); },
    resize(side: Side, value?: number) {
      setPrefs(prev => side === 'left'
        ? { ...prev, preferredSidebarWidth: value ?? defaults.preferredSidebarWidth }
        : { ...prev, preferredPreviewWidth: value ?? defaults.preferredPreviewWidth });
    },
  };
}
export const LayoutContext = createContext<ReturnType<typeof useWorkspaceLayout> | null>(null);
