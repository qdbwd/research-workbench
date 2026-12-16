import { useId, useState, type ReactNode } from 'react';
import { Button } from './Button';

export function Collapse({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  return <div id={id} className="ui-collapse" data-open={open} inert={!open} aria-hidden={!open}>
    <div>{children}</div>
  </div>;
}

export type GuideContent =
  | string
  | {
      purpose: ReactNode;
      steps?: readonly ReactNode[];
      note?: ReactNode;
    };

/** 默认收起的轻量使用说明；统一使用自然直白的“用途 + 步骤”结构，不再使用固定三栏模板。 */
export function useFeatureGuide(
  label: string,
  content: GuideContent,
  { initiallyOpen = false }: { initiallyOpen?: boolean } = {},
) {
  const [open, setOpen] = useState(initiallyOpen);
  const id = useId();
  return {
    trigger: <Button type="button" variant="secondary" compact pill aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>
      <span>{label}</span>
      <span aria-hidden="true" className="inline-flex size-4 items-center justify-center rounded-full border border-brand/40 text-[10px] font-bold leading-none">?</span>
    </Button>,
    panel: <Collapse open={open} id={id}>
      <div className="mb-3 grid gap-2 rounded-xl border border-[#cde0d8] bg-[#eef5f2]/80 px-3.5 py-3 text-xs leading-relaxed text-[#374151]">
        {typeof content === 'string' ? (
          <p className="m-0">{content}</p>
        ) : (
          <>
            <p className="m-0">
              <strong className="font-semibold text-brand">用途：</strong>
              {content.purpose}
            </p>
            {content.steps && content.steps.length > 0 && (
              <ol className="m-0 list-decimal space-y-1 pl-4 text-[#4b5563]">
                {content.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            )}
            {content.note && (
              <p className="m-0 text-[11.5px] text-muted">{content.note}</p>
            )}
          </>
        )}
      </div>
    </Collapse>,
  };
}

export function FeatureGuide({ label, content }: { label: string; content: GuideContent }) {
  const guide = useFeatureGuide(label, content);
  return <div className="space-y-2">{guide.trigger}{guide.panel}</div>;
}
