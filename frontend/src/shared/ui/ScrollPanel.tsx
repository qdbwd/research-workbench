import { useId, type ReactNode } from 'react';

export function ScrollPanel({ title, count, note, children, height = 'max-h-[248px]' }: {
  title: string;
  count?: number;
  note?: ReactNode;
  children: ReactNode;
  height?: string;
}) {
  const titleId = useId();
  return <section className="overflow-hidden rounded-2xl border border-line bg-white" aria-labelledby={titleId}>
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={titleId} className="m-0 text-sm font-semibold">{title}</h3>
        {count !== undefined && <span className="rounded-full border border-line bg-white px-2 py-0.5 text-[11px] font-medium text-[#4b5563]">共 {count} 条</span>}
      </div>
      {note && <span className="text-xs text-muted">{note}</span>}
    </header>
    <div tabIndex={0} role="region" aria-labelledby={titleId}
      className={`scrollbar-subtle ${height} divide-y divide-line overflow-y-auto overscroll-contain`}>
      {children}
    </div>
  </section>;
}
