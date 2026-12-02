import { useId, useState, type ReactNode } from 'react';
import { CircleHelp } from 'lucide-react';
import { Button } from './Button';

export function Collapse({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  return <div id={id} className="ui-collapse" data-open={open} inert={!open} aria-hidden={!open}>
    <div>{children}</div>
  </div>;
}

export function useFeatureGuide(label: string, entries: [ReactNode, ReactNode, ReactNode],
  headings: [string, string, string] = ['这是干嘛的？', '什么时候用？', '安全与撤销']) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return {
    trigger: <Button type="button" variant="brand" compact pill aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}><CircleHelp size={14} aria-hidden="true" />{label}</Button>,
    panel: <Collapse open={open} id={id}>
      <div className="mb-3 grid gap-2.5 rounded-xl border border-[#cde0d8] bg-[#eef5f2]/70 p-3.5 text-xs min-[640px]:grid-cols-3">
        {entries.map((content, index) => <div key={headings[index]} className="rounded-lg border border-[#cde0d8]/70 bg-white/90 p-2.5">
          <div className="mb-1 font-semibold text-brand">{headings[index]}</div>
          <div className="leading-relaxed text-[#4b5563]">{content}</div>
        </div>)}
      </div>
    </Collapse>,
  };
}

export function FeatureGuide({ label, entries }: { label: string; entries: [ReactNode, ReactNode, ReactNode] }) {
  const guide = useFeatureGuide(label, entries);
  return <div className="space-y-2">{guide.trigger}{guide.panel}</div>;
}
