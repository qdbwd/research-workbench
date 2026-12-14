import { useContext, useEffect, useRef, useState } from 'react';
import { LayoutContext, MIN_PREVIEW, MIN_SIDEBAR, type Side } from './layoutPreferences';

export function ResizeHandle({ side }: { side: Side }) {
  const layout = useContext(LayoutContext);
  const [drag, setDrag] = useState<{ id: number; start: number; width: number }>();
  const activeDrag = useRef(false);
  const setDragging = layout?.setDragging;
  useEffect(() => () => {
    if (activeDrag.current) {
      activeDrag.current = false;
      setDragging?.(false);
    }
  }, [setDragging]);
  if (!layout) return null;
  const { widths, lock, resize } = layout;
  const left = side === 'left';
  const min = left ? MIN_SIDEBAR : MIN_PREVIEW;
  const max = left ? widths.leftMaxDynamic : widths.rightMaxDynamic;
  const now = widths[side];
  if (!now) return null;
  const adjust = (start: number, dx: number) =>
    resize(side, Math.round(Math.max(min, Math.min(max, start + (left ? dx : -dx)))));
  const stopDrag = () => {
    if (!activeDrag.current) return;
    activeDrag.current = false;
    setDrag(undefined);
    setDragging?.(false);
  };
  return <div className={'resize-handle resize-' + side} data-dragging={!!drag}
    role="separator" aria-label={left ? '调整左侧导航栏宽度' : '调整右侧资料栏宽度'}
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={now} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0 || drag) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      activeDrag.current = true;
      setDragging?.(true);
      lock(side);
      setDrag({ id: event.pointerId, start: event.clientX, width: now });
    }}
    onPointerMove={event => {
      if (drag && event.pointerId === drag.id) adjust(drag.width, event.clientX - drag.start);
    }}
    onPointerUp={event => {
      if (event.pointerId !== drag?.id) return;
      const target = event.currentTarget;
      if (!target.hasPointerCapture || target.hasPointerCapture(event.pointerId)) {
        try { target.releasePointerCapture?.(event.pointerId); } catch { /* 捕获已提前释放时忽略。 */ }
      }
      stopDrag();
    }}
    onPointerCancel={stopDrag}
    onLostPointerCapture={stopDrag}
    onDoubleClick={() => resize(side)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' || event.key === '0') resize(side);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        lock(side);
        adjust(now, (event.shiftKey ? 48 : 16) * (event.key === 'ArrowLeft' ? -1 : 1));
      } else return;
      event.preventDefault();
    }}>
    {drag && <span className="resize-tooltip">{now}px</span>}
  </div>;
}
