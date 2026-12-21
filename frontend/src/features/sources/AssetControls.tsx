import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';

export const card =
  'flex min-w-0 flex-wrap items-start justify-between gap-3 rounded-xl border border-line px-4 py-3.5 text-[13px] leading-[1.6] [overflow-wrap:anywhere] transition-colors hover:border-[#cde0d8]';
export const main = 'min-w-0 flex-[1_1_240px] max-md:basis-full';
export const title =
  'flex flex-wrap items-center gap-[7px] [&>h3]:m-0 [&>h3]:text-sm [&>h3]:font-semibold';
export const meta = 'mt-[5px] flex flex-wrap gap-x-3 gap-y-1.5 text-xs text-muted tabular-nums';
export const actions = 'flex min-w-0 flex-wrap items-center gap-1.5 max-md:[&>button]:min-h-9';
export const info = 'rounded-lg border border-line bg-canvas px-3 py-[9px] text-xs text-control';
export const warning =
  'rounded-lg border border-[#fde68a] bg-[#fef3c7] px-3 py-2.5 text-[12.5px] text-[#b45309] [overflow-wrap:anywhere]';
export const fields =
  'grid min-w-0 gap-3.5 text-[13px] [overflow-wrap:anywhere] [&_label]:m-0 [&_label]:grid [&_label]:gap-1.5 [&_label]:text-[13px] [&_input]:min-w-0 [&_textarea]:min-w-0';
export const dialogFields = fields + ' m-0 border-0 p-0';
export const pair = 'grid min-w-0 gap-3 md:grid-cols-2';
export const ghost =
  'min-h-8 rounded-lg bg-transparent px-2 text-xs text-control hover:bg-canvas hover:text-ink';
export function Chips<K extends string>({
  label,
  options,
  value,
  choose,
  disabled,
  reason,
}: {
  label: string;
  options: Record<K, string>;
  value: K;
  choose: (k: K) => void;
  disabled?: (k: K) => boolean;
  reason?: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-[5px]">
      {(Object.keys(options) as K[]).map((k) => (
        <button
          key={k}
          type="button"
          aria-pressed={k === value}
          disabled={disabled?.(k)}
          aria-describedby={disabled?.(k) ? reason : undefined}
          onClick={() => choose(k)}
          className={
            'rounded-full border px-2.5 py-1 text-xs max-md:min-h-8 disabled:opacity-50 ' +
            (k === value
              ? 'border-[#cde0d8] bg-[#eef5f2] font-semibold text-brand'
              : 'border-line bg-white text-control enabled:hover:bg-canvas')
          }
        >
          {options[k]}
        </button>
      ))}
    </div>
  );
}
export const clampPercent = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(n, 100)) : 0);
export function Track({
  percent,
  reserved = 0,
  color = 'bg-brand',
}: {
  percent?: number;
  reserved?: number;
  color?: string;
}) {
  const used = clampPercent(percent ?? 0);
  const held = Math.min(100 - used, clampPercent(reserved));
  return (
    <div
      role="progressbar"
      aria-valuenow={percent === undefined ? undefined : Math.floor(used + held)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="flex h-[7px] overflow-hidden rounded-full bg-line"
    >
      <div className={color + ' motion-safe:transition-[width]'} style={{ width: used + '%' }} />
      <div className="bg-[#93c5b7]" style={{ width: held + '%' }} />
    </div>
  );
}
export function Retry({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="mb-3 flex flex-wrap items-start gap-2">
      <ErrorBox message={error} />
      <Button compact variant="secondary" onClick={retry}>
        重试
      </Button>
    </div>
  );
}
