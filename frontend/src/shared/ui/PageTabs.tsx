import type { ReactNode } from 'react';

/** 宽屏单行下划线，窄屏折行胶囊。选中状态由页面 URL 决定。 */
export function PageTabs<T extends string>({
  label,
  tabs,
  active,
  select,
}: {
  label: string;
  tabs: readonly { id: T; title: string; badge?: ReactNode }[];
  active: T;
  select: (id: T) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="mb-[18px] flex gap-5 overflow-x-auto border-b border-line max-md:flex-wrap max-md:gap-1.5 max-md:border-0"
    >
      {tabs.map(({ id, title, badge }) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={id === active}
          onClick={() => select(id)}
          className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 border-b-2 border-transparent px-0.5 py-2.5 text-[13.5px] font-medium whitespace-nowrap text-muted tabular-nums hover:text-ink aria-selected:border-brand aria-selected:font-semibold aria-selected:text-brand max-md:min-h-9 max-md:rounded-full max-md:border max-md:border-line max-md:bg-white max-md:px-3 max-md:py-1.5 max-md:text-[12.5px] max-md:aria-selected:border-[#cde0d8] max-md:aria-selected:bg-[#eef5f2]"
        >
          {title}
          {badge}
        </button>
      ))}
    </div>
  );
}
