import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export type MenuPoint = { x: number; y: number };
export type DirectoryMenuItem = {
  id?: string;
  label: string;
  icon?: LucideIcon;
  shortcut?: string;
  action?: () => void;
  children?: DirectoryMenuItem[];
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
};

const itemStyle = 'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left leading-5 hover:bg-canvas focus:bg-canvas disabled:opacity-50';
export const directoryIconButton = 'grid size-5 max-md:size-8 max-md:rounded-lg shrink-0 place-items-center rounded text-muted hover:bg-[#dde2e6] hover:text-ink focus-visible:text-ink disabled:opacity-50';
const buttons = (menu?: HTMLDivElement | null) =>
  Array.from(menu?.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"]:not(:disabled), :scope > div > [role="menuitem"]:not(:disabled)') ?? []);

/** 右键与更多按钮共用菜单。窄屏把二级菜单展开在原位，避免超出可见区域。 */
export function DirectoryMenu({ label, point, items, contained, onClose }: {
  label: string;
  point: MenuPoint;
  items: (DirectoryMenuItem | null)[];
  contained?: boolean;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const main = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const openFromKeyboard = useRef(false);

  useLayoutEffect(() => {
    const pane = main.current!;
    const place = () => {
      pane.style.left = `${Math.max(8, Math.min(point.x, window.innerWidth - pane.offsetWidth - 8))}px`;
      pane.style.top = `${Math.max(8, Math.min(point.y, window.innerHeight - pane.offsetHeight - 8))}px`;
    };
    place();
    buttons(pane)[0]?.focus({ preventScroll: true });
  }, [point]);

  useLayoutEffect(() => {
    const child = submenu.current;
    if (!child) return;
    const pane = main.current!;
    if (window.innerWidth < 760) {
      // 移动端原位展开增加菜单高度，确保新出现的选项仍在视口内。
      pane.style.top = `${Math.max(8, Math.min(point.y, window.innerHeight - pane.offsetHeight - 8))}px`;
    } else {
      const { top, right } = pane.getBoundingClientRect();
      child.style.setProperty('--submenu-top', `${Math.min(0, window.innerHeight - top - child.parentElement!.offsetTop - child.offsetHeight - 8)}px`);
      if (right + child.offsetWidth + 8 > window.innerWidth) {
        child.style.setProperty('--submenu-left', 'auto');
        child.style.setProperty('--submenu-right', '100%');
      }
    }
    if (openFromKeyboard.current) buttons(child)[0]?.focus();
    openFromKeyboard.current = false;
  }, [opened, point.y]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!main.current?.contains(event.target as Node)) onClose(false);
    };
    const scroll = (event: Event) => {
      if (!main.current?.contains(event.target as Node)) onClose(false);
    };
    const resize = () => onClose(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [onClose]);

  function open(label: string, focus: boolean) {
    if (label === opened && focus) {
      buttons(submenu.current)[0]?.focus();
      return;
    }
    openFromKeyboard.current = focus;
    setOpened(label);
  }

  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    const focused = document.activeElement;
    const inChild = Boolean(submenu.current?.contains(focused));
    if (event.key === 'Tab') {
      onClose();
    } else if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      if (inChild) {
        setOpened(null);
        buttons(main.current).find(button => button.getAttribute('aria-expanded') === 'true')?.focus();
      } else if (event.key === 'Escape') {
        onClose();
      }
    } else if (event.key === 'ArrowRight' && !inChild && focused instanceof HTMLButtonElement && focused.getAttribute('aria-haspopup')) {
      event.preventDefault();
      open(focused.dataset.menuLabel!, true);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const siblings = buttons(inChild ? submenu.current : main.current);
      const index = siblings.findIndex(button => button === focused);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? siblings.length - 1
        : (index + step + siblings.length) % siblings.length;
      siblings[next]?.focus();
      if (!inChild && siblings[next]?.dataset.menuLabel !== opened) setOpened(null);
    } else if (!event.altKey && !event.ctrlKey && !event.metaKey && !inChild) {
      buttons(main.current).find(button => button.dataset.shortcut === event.key.toUpperCase())?.click();
    }
  }

  function entry(item: DirectoryMenuItem) {
    const Icon = item.icon;
    return (
      <button key={item.id ?? item.label} type="button" role="menuitem" className={`${itemStyle} ${item.danger ? 'text-danger hover:bg-red-50' : ''}`}
        data-menu-label={item.label} data-shortcut={item.shortcut} disabled={item.disabled}
        aria-haspopup={item.children ? 'menu' : undefined} aria-expanded={item.children ? opened === item.label : undefined}
        aria-keyshortcuts={item.shortcut}
        onClick={() => {
          if (item.children) open(item.label, true);
          else {
            onClose();
            item.action?.();
          }
        }}>
        {Icon && <Icon size={14} strokeWidth={1.7} aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {item.children && <ChevronRight size={13} strokeWidth={1.7} className="text-muted" aria-hidden="true" />}
        {item.checked && <Check size={13} strokeWidth={1.7} className="text-brand" aria-hidden="true" />}
        {item.shortcut && <span className="text-[10px] text-muted" aria-hidden="true">{item.shortcut}</span>}
      </button>
    );
  }

  const content = <div ref={main} role="menu" aria-label={label} onKeyDown={keydown}
    className="fixed z-50 w-48 rounded-2xl border border-line bg-white p-1.5 text-xs text-ink shadow-[0_12px_32px_rgba(15,23,42,0.12)] max-md:max-h-[calc(100dvh-16px)] max-md:overflow-y-auto">
    {items.map((item, index) => item ? <div key={item.id ?? item.label} className="relative"
      onPointerEnter={() => item.children && !item.disabled ? open(item.label, false) : setOpened(null)}>
      {entry(item)}
      {item.children && opened === item.label && <div ref={submenu} role="menu" aria-label={item.label}
        className="max-h-[min(240px,60dvh)] overflow-y-auto rounded-xl border border-line bg-white p-1 md:absolute md:top-[var(--submenu-top,0px)] md:right-[var(--submenu-right,auto)] md:left-[var(--submenu-left,100%)] md:z-10 md:w-44 md:shadow-lg">
        {item.children.map(entry)}
      </div>}
    </div> : <div key={index} role="separator" className="my-1 h-px bg-line" />)}
  </div>;
  return contained ? content : createPortal(content, document.body);
}
