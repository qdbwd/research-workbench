import { useId, type ReactNode } from 'react';

export function ScrollPanel({
  title, count, note, children, height = 'max-h-[248px]', actions, beforeScroll, compact = false, hideHeader = false,
}: {
  title: string;
  count?: number;
  note?: ReactNode;
  children: ReactNode;
  height?: string;
  actions?: ReactNode;
  beforeScroll?: ReactNode;
  compact?: boolean;
  hideHeader?: boolean;
}) {
  const titleId = useId();
  return <section className={`min-w-0 overflow-hidden border border-line bg-white ${compact ? 'rounded-xl' : 'rounded-2xl'}`} aria-labelledby={titleId}>
    {hideHeader ? <h3 id={titleId} className="sr-only">{title}</h3> :
    <header className={`flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas ${compact ? 'px-3.5 py-[11px]' : 'px-4 py-3'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={titleId} className="m-0 text-sm font-semibold">{title}</h3>
        {count !== undefined && <span className="rounded-full border border-line bg-white px-2 py-0.5 text-[11px] font-medium text-[#4b5563]">{compact ? count : `共 ${count} 条`}</span>}
      </div>
      {note && <span className="text-xs text-muted">{note}</span>}
      {actions}
    </header>}
    {beforeScroll}
    <div tabIndex={0} role="region" aria-labelledby={titleId}
      className={`scrollbar-subtle ${height} divide-y divide-line overflow-y-auto overscroll-contain`}>
      {children}
    </div>
  </section>;
}
