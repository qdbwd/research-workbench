import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button';

let openDialogs = 0;
let initialBodyOverflow = '';

/** 原生模态层约束背景交互；React 卸载时显式返回触发按钮，避免焦点落到 body。 */
export function Dialog({
  title,
  children,
  footer,
  footerStart,
  onClose,
  busy = false,
  placement = 'center',
  scrollBody = true,
  size,
  subtitle,
  icon,
  headerActions,
  neutralBackdrop = false,
  confirmation = false,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  footerStart?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  placement?: 'center' | 'side';
  scrollBody?: boolean;
  size?: 'small' | 'narrow' | 'compact' | 'medium' | 'wide' | 'large';
  subtitle?: string;
  icon?: ReactNode;
  headerActions?: ReactNode;
  neutralBackdrop?: boolean;
  confirmation?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (openDialogs === 0) {
      initialBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    openDialogs += 1;
    dialog.showModal();
    return () => {
      dialog.close();
      openDialogs -= 1;
      if (openDialogs === 0) document.body.style.overflow = initialBodyOverflow;
      queueMicrotask(() => {
        if (!dialog.open && returnTo?.isConnected) returnTo.focus({ preventScroll: true });
      });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClick={event => {
        if (neutralBackdrop && !busy && event.target === event.currentTarget) onClose();
      }}
      aria-describedby={subtitle ? `${titleId}-description` : undefined}
      onCancel={(event) => {
        // React 会把嵌套 dialog 的 cancel 冒泡给外层；Escape 每次只关闭当前层。
        event.stopPropagation();
        event.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if ((event.target as Element).closest('dialog') !== event.currentTarget) return;
        // search 输入会先消费 Escape 清空查询，浏览器因此不触发 cancel。
        // 模态层统一处理关闭；阻止冒泡，使嵌套详情只关闭最上层。
        if (event.key === 'Escape') {
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          event.stopPropagation();
          event.preventDefault();
          if (!busy) onClose();
          return;
        }
        // 浏览器允许 Tab 从原生 dialog 暂时移向浏览器栏；管理表单在首尾循环。
        // 嵌套详情只由最上层 dialog 处理，避免父框抢走焦点。
        if (event.key !== 'Tab') return;
        const focusable = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled):not([type="hidden"]):not([tabindex="-1"]), textarea:not(:disabled), a[href], [tabindex="0"]',
          ),
        ).filter((element) => element.offsetParent !== null && !element.closest('[inert]'));
        const first = focusable[0];
        const last = focusable.at(-1);
        if (!first) {
          event.preventDefault();
          event.currentTarget.focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
      className={`fixed max-w-none border border-line bg-white p-0 text-ink shadow-xl open:flex open:flex-col ${
        confirmation ? 'backdrop:bg-[#0f172a]/36 shadow-[0_20px_50px_rgba(15,23,42,0.2)]'
          : neutralBackdrop ? 'backdrop:bg-black/35 backdrop:backdrop-blur-[1px]' : 'backdrop:bg-[#102e27]/35'
      } ${
        placement === 'side'
          ? 'inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-[min(520px,100%)] rounded-l-2xl max-md:rounded-none'
          : `inset-0 m-auto max-h-[90dvh] rounded-2xl max-md:max-h-[94dvh] ${confirmation ? 'w-[min(440px,calc(100%_-_32px))]' : size === 'large' ? 'w-[min(720px,calc(100%_-_24px))]' : size === 'wide' ? 'w-[min(800px,calc(100%_-_24px))]' : size === 'small'
            ? 'w-[min(384px,calc(100%_-_20px))]' : size === 'compact'
              ? 'w-[min(576px,calc(100%_-_20px))]' : size === 'medium'
                ? 'w-[min(672px,calc(100%_-_24px))]' : size === 'narrow'
                  ? 'w-[min(512px,calc(100%_-_32px))]' : 'w-[min(800px,calc(100%_-_32px))] max-md:w-[calc(100%_-_20px)]'}`
      }`}
    >
      <header className={`flex shrink-0 items-center justify-between gap-4 ${
        confirmation ? 'px-5 pt-[18px] pb-3' : `border-b border-line max-md:px-4 ${
          size && size !== 'medium' && size !== 'wide' ? 'px-5 py-3.5' : 'px-6 py-4'}`
      }`}>
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          {icon && <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[#eef5f2] text-brand" aria-hidden="true">{icon}</span>}
          <div className="min-w-0">
            <h2 id={titleId} className={`m-0 break-words font-semibold ${confirmation ? 'text-[15px]' : size === 'medium' || size === 'wide' ? 'text-base' : size ? 'text-sm' : 'text-lg'}`}>{title}</h2>
            {subtitle && <p id={`${titleId}-description`} className="m-0 mt-0.5 text-[11px] text-muted">{subtitle}</p>}
          </div>
          {headerActions}
        </div>
        {!confirmation && <Button
          type="button"
          className="max-md:min-h-9 max-md:min-w-9"
          aria-label={`关闭${title}`}
          disabled={busy}
          onClick={onClose}
          variant="secondary"
          compact
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </Button>}
      </header>
      <div className={confirmation ? 'scrollbar-subtle flex min-h-0 flex-col gap-[9px] overflow-y-auto overscroll-contain px-5 text-[13px] leading-[1.65] text-control [&>p]:m-0' : scrollBody
        ? `scrollbar-subtle min-h-0 overflow-y-auto overscroll-contain max-md:px-4 ${(size === 'medium' || size === 'wide') ? 'p-6' : size === 'narrow' ? 'p-5' : size ? 'px-5 py-4' : 'px-6 py-5'} ${placement === 'side' ? 'grow' : ''}`
        : 'flex min-h-0 flex-1 flex-col overflow-hidden'}>
        {children}
      </div>
      {footer && (
        <footer className={`flex shrink-0 flex-wrap items-center justify-end ${
          confirmation ? 'gap-2 px-5 pt-4 pb-[18px]' : `border-t border-line max-md:px-4 ${
            (size === 'medium' || size === 'wide') ? 'gap-2 bg-canvas px-6 py-3.5' : size ? 'gap-2 bg-canvas px-5 py-3' : 'gap-3 bg-white px-6 py-4'}`
        }`}>
          {footerStart && <div className="mr-auto text-xs text-control">{footerStart}</div>}
          {footer}
        </footer>
      )}
    </dialog>
  );
}
