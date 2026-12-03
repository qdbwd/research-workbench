import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, CircleHelp } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { Button } from './Button';
import { Dialog } from './Dialog';

export type ReturnNavState = {
  returnTo?: string;
  returnLabel?: string;
};

/** 构造安全的同站返回来源状态，供跨页跳转后 BackLink 精确回到真实来路。 */
export function returnLinkState(
  from: { pathname: string; search?: string } | string,
  returnLabel: string,
): ReturnNavState {
  const returnTo = typeof from === 'string' ? from : `${from.pathname}${from.search ?? ''}`;
  return { returnTo, returnLabel };
}

function safeReturnPath(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return null;
  return candidate;
}

export function BackLink({
  to,
  children,
  useStateReturn = true,
  className = 'mb-5 rounded-full',
}: {
  to: string;
  children: ReactNode;
  useStateReturn?: boolean;
  className?: string;
}) {
  const { state } = useLocation();
  const nav = (state && typeof state === 'object' ? state : null) as ReturnNavState | null;
  const fromPath = useStateReturn ? safeReturnPath(nav?.returnTo) : null;
  const target = fromPath ?? to;
  const label =
    fromPath && typeof nav?.returnLabel === 'string' && nav.returnLabel.trim()
      ? nav.returnLabel
      : children;
  return (
    <Link to={target} className={'button button-secondary ' + className}>
      <ArrowLeft size={16} aria-hidden="true" /> {label}
    </Link>
  );
}

export function HelpHint({ label, children }: { label: string; children: string }) {
  const id = useId();
  return (
    <span className="group relative inline-flex">
      <button type="button" className="rounded-lg p-1.5 text-control hover:bg-canvas"
        aria-label={label} aria-describedby={id}>
        <CircleHelp size={17} />
      </button>
      <span id={id} role="tooltip" className="pointer-events-none absolute top-full left-0 z-20 hidden w-[min(260px,calc(100vw_-_156px))] rounded-lg border border-line bg-white p-3 text-left text-xs font-normal text-ink shadow-md group-hover:block group-focus-within:block">
        {children}
      </span>
    </span>
  );
}

export function DetailDialog({
  title, children, className = '', onOpenChange, trigger = title, open: controlledOpen,
  primary = false, footer, busy = false, size, neutralBackdrop = false,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  trigger?: ReactNode;
  open?: boolean;
  primary?: boolean;
  footer?: ReactNode;
  busy?: boolean;
  size?: 'small' | 'narrow' | 'compact' | 'medium' | 'wide';
  neutralBackdrop?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  function change(value: boolean) {
    if (controlledOpen === undefined) setOpen(value);
    onOpenChange?.(value);
  }
  return (
    <div className={className}>
      <Button type="button" variant={primary ? 'primary' : 'secondary'} compact
        className={primary ? 'min-h-8' : 'max-w-full whitespace-normal text-left'}
        onClick={() => change(true)}>{trigger}</Button>
      {open && <Dialog title={title} onClose={() => change(false)} footer={footer} busy={busy}
        size={size} neutralBackdrop={neutralBackdrop}>{children}</Dialog>}
    </div>
  );
}

export function WorkbenchHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <p className="mb-2 text-sm font-semibold text-brand">{eyebrow}</p>
        <h1 className="m-0 text-[clamp(1.5rem,4vw,2.15rem)] font-semibold leading-tight [overflow-wrap:anywhere]">
          {title}
        </h1>
        {description && (
          <p className="mt-2 mb-0 max-w-[65ch] text-sm leading-relaxed text-control">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function WorkbenchPanel({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-2xl border border-line bg-white px-5 py-4 md:px-6 md:py-5">
      <h2 className="m-0 text-base font-semibold">{title}</h2>
      {description && <p className="mt-1 mb-0 text-sm text-control">{description}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}
