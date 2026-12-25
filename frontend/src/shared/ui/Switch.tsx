/** 带可见说明的紧凑开关，保留原生按钮的键盘交互。 */
export function Switch({ checked, disabled, onChange, children, hideLabel, 'aria-describedby':description }: {
  'aria-describedby'?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  children: string;
  hideLabel?: boolean;
}) {
  return <button type="button" role="switch" aria-describedby={description} aria-checked={checked} disabled={disabled}
    onClick={() => onChange(!checked)}
    className="group inline-flex max-w-full cursor-pointer items-center gap-2 text-left text-[12.5px] text-control disabled:cursor-not-allowed disabled:opacity-50">
    <span aria-hidden="true" className="relative h-[19px] w-[34px] shrink-0 rounded-full border border-[#d1d5db] bg-line transition-colors group-aria-checked:border-brand group-aria-checked:bg-brand">
      <span className="absolute top-0.5 left-0.5 size-[13px] rounded-full bg-white shadow-sm transition-transform group-aria-checked:translate-x-[15px]" />
    </span>
    {hideLabel ? <span className="sr-only">{children}</span> : children}
  </button>;
}
