import type { ComponentProps, ReactNode, RefObject } from 'react';
import { Button } from '../../shared/ui/Button';
import { ComposerControls } from './ComposerControls';

export function Composer({
  withBanner, input, value, readOnly, submitDisabled, queueEditPosition, editing, placeholder,
  beforeInput, notice, onEdit, onCancelEdit, onSubmit, controls,
}: {
  withBanner: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  value: string;
  readOnly: boolean;
  submitDisabled: boolean;
  queueEditPosition: number;
  editing: boolean;
  placeholder: string;
  beforeInput?: ReactNode;
  notice?: ReactNode;
  onEdit: (value: string) => void;
  onCancelEdit: () => void;
  onSubmit: (steer?: boolean) => void;
  controls?: ComponentProps<typeof ComposerControls>;
}) {
  return <form className={`composer composer-box relative m-0 w-full border border-line bg-white px-[15px] pt-[13px] pb-2.5 focus-within:border-[#cbd5e1] max-md:px-2.5 max-md:pt-2.5 max-md:pb-2 ${
    withBanner ? 'rounded-[16px] shadow-[0_1px_4px_rgba(15,23,42,0.03)]'
      : 'rounded-[20px] shadow-[0_2px_12px_rgba(15,23,42,0.04)]'
  }`} onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
    {queueEditPosition >= 0 && <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-1.5 text-xs text-brand">
      <span>正在编辑第 {queueEditPosition + 1} 条排队消息（保存后保持原顺位）</span>
      <Button type="button" variant="secondary" compact onClick={onCancelEdit}>取消编辑</Button>
    </div>}
    {beforeInput && <div className="active-caps-strip -mx-[15px] mb-2 flex flex-wrap items-center gap-[5px] border-b border-line px-3 pb-1.5 max-md:-mx-2.5">{beforeInput}</div>}
    <label className="sr-only" htmlFor="message">发送给研发助手的消息</label>
    <textarea ref={input} id="message" rows={2} value={value} placeholder={placeholder} disabled={readOnly}
      className="min-h-[44px] max-h-[140px] resize-none border-0 p-0 text-[14.5px] placeholder:text-[#9ca3af] focus:outline-none"
      onChange={(event) => onEdit(event.target.value)}
      onKeyDown={(event) => {
        // 中文输入法选字期间不要把 Enter 当作发送。
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (editing && event.key === 'Escape') {
          event.preventDefault();
          onCancelEdit();
        } else if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          if (!submitDisabled) onSubmit(event.altKey);
        }
      }} />
    {notice}
    {controls && <ComposerControls {...controls} />}
  </form>;
}
