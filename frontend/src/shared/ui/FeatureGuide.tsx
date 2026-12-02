import { useId, useState, type ReactNode } from 'react';
import { Button } from './Button';

export function Collapse({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  return <div id={id} className="ui-collapse" data-open={open} inert={!open} aria-hidden={!open}>
    <div>{children}</div>
  </div>;
}

type GuideEntries = string | [ReactNode, ReactNode, ReactNode];

export function useFeatureGuide(label: string, entries: GuideEntries,
  headings: [string, string, string] = ['这是干嘛的？', '什么时候用？', '安全与撤销'],
  { initiallyOpen = false, flat = false }: { initiallyOpen?: boolean; flat?: boolean } = {}) {
  const [open, setOpen] = useState(initiallyOpen);
  const id = useId();
  return {
    trigger: <Button type="button" variant="brand" compact pill aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>
      <span>{label}</span>
      <span aria-hidden="true" className="inline-flex size-4 items-center justify-center rounded-full border border-brand/40 text-[10px] font-bold leading-none">?</span>
    </Button>,
    panel: <Collapse open={open} id={id}>
      {typeof entries === 'string' ? (
        <div className="mb-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2]/75 p-3.5 text-xs text-[#4b5563]">
          {entries}
        </div>
      ) : (
        <div className="mb-3 grid gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2]/70 p-3.5 text-xs min-[640px]:grid-cols-3">
          {entries.map((content, index) => (
            <div key={headings[index]} className={flat ? 'min-w-0' : 'rounded-lg border border-[#cde0d8]/70 bg-white/90 p-2.5'}>
              <div className="mb-1 font-semibold text-brand">{headings[index]}</div>
              <div className="leading-relaxed text-[#4b5563]">{content}</div>
            </div>
          ))}
        </div>
      )}
    </Collapse>,
  };
}

export function FeatureGuide({ label, entries }: { label: string; entries: GuideEntries }) {
  const guide = useFeatureGuide(label, entries);
  return <div className="space-y-2">{guide.trigger}{guide.panel}</div>;
}
