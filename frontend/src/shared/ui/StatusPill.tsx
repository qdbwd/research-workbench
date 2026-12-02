import type { ReactNode } from 'react';

const tones = {
  success: 'border-[#cde0d8] bg-[#eef5f2] text-brand',
  warning: 'border-[#fde68a] bg-[#fef3c7] text-[#b45309]',
  danger: 'border-[#f5c2c0] bg-[#fef2f2] text-[#a03e36]',
  neutral: 'border-line bg-canvas text-control',
};

export function StatusPill({ children, tone = 'neutral', square = false }: {
  children: ReactNode;
  tone?: keyof typeof tones;
  square?: boolean;
}) {
  return <span className={`inline-flex shrink-0 items-center whitespace-nowrap border px-2 py-0.5 text-[11px] font-medium ${square ? 'rounded-md' : 'rounded-full'} ${tones[tone]}`}>
    {children}
  </span>;
}
