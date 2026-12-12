import { useEffect, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { FOCUS_LABELS, focusKeys, type SearchFocus } from '../../shared/types/search';

export function SearchChip({
  focus,
  pendingStart,
  change,
  close,
}: {
  focus: SearchFocus;
  pendingStart?: boolean;
  change: (focus: SearchFocus) => void;
  close: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <span
      ref={box}
      className="capability-chip relative border-[#cde0d8] bg-[#eef5f2] text-brand max-md:static"
    >
      <button
        ref={trigger}
        type="button"
        className="capability-chip-trigger flex items-center gap-1"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {pendingStart && '研发启动后首条消息 · '}深度搜索 · {FOCUS_LABELS[focus]} <ChevronDown size={12} />
      </button>
      <button type="button" aria-label="关闭深度搜索" onClick={close}>
        <X size={13} />
      </button>
      {open && (
        <span
          role="menu"
          aria-label="来源偏好"
          className="absolute bottom-full left-0 z-30 mb-2 grid w-52 rounded-xl border border-line bg-white p-1.5 shadow-lg max-md:inset-x-2 max-md:w-auto"
        >
          {focusKeys.map((key) => (
            <button
              type="button"
              key={key}
              role="menuitemradio"
              aria-checked={key === focus}
              className="flex justify-between rounded-lg p-2 text-left text-[13px] text-control aria-checked:bg-[#eef5f2] aria-checked:text-brand"
              onClick={() => {
                change(key);
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              {FOCUS_LABELS[key]}
              {key === focus && <span>已选</span>}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
