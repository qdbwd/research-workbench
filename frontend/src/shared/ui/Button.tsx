import type { ComponentProps } from 'react';

const variants = {
  primary: '',
  secondary: 'button-secondary',
  subtleDanger: 'button-subtle-danger',
  danger: 'button-danger',
};

/** 原生按钮、操作链接共用相同的边框、尺寸与交互状态。 */
export function Button({ className = '', variant = 'primary', compact, pill, ...props }: ComponentProps<'button'> & {
  variant?: keyof typeof variants;
  compact?: boolean;
  pill?: boolean;
}) {
  return <button {...props} className={`button ${variants[variant]} ${compact ? 'button-compact' : ''} ${pill ? 'button-pill' : ''} ${className}`} />;
}
