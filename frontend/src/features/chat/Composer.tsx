import { EditorImages } from './images/ImageViews';
import type { ImageEditor } from './images/useImageEditor';
import { Clock } from 'lucide-react';
import { useState, useId, useLayoutEffect, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Button } from '../../shared/ui/Button';
import { ComposerControls } from './ComposerControls';

export function Composer({
  cooldown, withBanner, input, value, readOnly, submitDisabled, queueEditPosition, editing, placeholder,
  beforeInput, notice, images, researchStart = false, onEdit, onCancelEdit, onSubmit, controls,
}: {
  cooldown?: number;
  withBanner: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  value: string;
  readOnly: boolean;
  submitDisabled: boolean;
  queueEditPosition: number;
  editing: boolean;
  placeholder: string;
  images?: ImageEditor;
  researchStart?: boolean;
  beforeInput?: ReactNode;
  notice?: ReactNode;
  onEdit: (value: string) => void;
  onCancelEdit: () => void;
  onSubmit: (steer?: boolean) => void;
  controls?: ComponentProps<typeof ComposerControls>;
}) {
  const cooldownId = useId();
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    const viewportCap = typeof window !== 'undefined' && window.innerHeight > 0
      ? Math.floor(window.innerHeight * 0.36)
      : 280;
    const maxHeight = Math.min(viewportCap || 280, 280);
    const scrollHeight = el.scrollHeight;
    if (scrollHeight > 0) {
      const nextHeight = Math.min(Math.max(scrollHeight, 44), maxHeight);
      el.style.height = `${nextHeight}px`;
      el.style.overflowY = scrollHeight > maxHeight ? 'auto' : 'hidden';
    } else {
      el.style.overflowY = 'hidden';
    }
  }, [input, value]);

  return <form {...images?.dragProps} className={`composer composer-box relative m-0 w-full border border-line bg-white px-[15px] pt-[13px] pb-2.5 focus-within:border-[#cbd5e1] max-md:px-2.5 max-md:pt-2.5 max-md:pb-2 ${
    withBanner ? 'rounded-[16px] shadow-[0_1px_4px_rgba(15,23,42,0.03)]'
      : 'rounded-[20px] shadow-[0_2px_12px_rgba(15,23,42,0.04)]'
  }`} onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
    {queueEditPosition >= 0 && <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-1.5 text-xs text-brand">
      <span>正在编辑第 {queueEditPosition + 1} 条排队消息（保存后保持原顺位）</span>
      <Button type="button" variant="secondary" compact onClick={onCancelEdit}>取消编辑</Button>
    </div>}
    {beforeInput && <div className="active-caps-strip -mx-[15px] mb-2 flex flex-wrap items-center gap-[5px] border-b border-line px-3 pb-1.5 max-md:-mx-2.5">{beforeInput}</div>}
    {images&&<EditorImages editor={images} queueEdit={editing} researchStart={researchStart}/>}
    <label className="sr-only" htmlFor="message">发送给研发助手的消息</label>
    <textarea onPaste={images?.paste} ref={input} id="message" rows={2} value={value} placeholder={placeholder} disabled={readOnly}
      className="scrollbar-subtle min-h-[44px] max-h-[min(36dvh,280px)] resize-none border-0 p-0 text-[14.5px] leading-relaxed placeholder:text-[#9ca3af] focus:outline-none"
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
    {!!cooldown && <CooldownNotice seconds={cooldown} id={cooldownId} />}
    {controls && <ComposerControls {...controls} cooldownId={cooldown ? cooldownId : undefined} />}
  </form>;
}

function CooldownNotice({ seconds, id }: { seconds: number; id: string }) {
  const [dismissed, dismiss] = useState(false);
  if (dismissed) {
    return <div id={id} className="mt-1.5 text-xs text-muted tabular-nums">
      限流冷却中，剩余 {seconds} 秒后可重新发送（草稿已完整保留）。
    </div>;
  }
  return <div id={id} role="alert" className="mt-2 flex items-center gap-2 rounded-lg border border-[#fde68a] bg-[#fef3c7] px-3 py-2 text-xs text-[#b45309] tabular-nums">
    <Clock size={15} className="shrink-0"/>
    <span className="flex-1">操作过于频繁，请在 <strong>{seconds} 秒</strong> 后再发送（输入框草稿已完整保留）。</span>
    <Button type="button" className="button-quiet text-xs" compact onClick={() => dismiss(true)}>知道了</Button>
  </div>;
}
