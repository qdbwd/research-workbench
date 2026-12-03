import {
  Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState,
  type AriaAttributes, type KeyboardEvent, type ReactNode,
} from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { createPortal } from 'react-dom';

type OptionProps = { value: string | number; disabled?: boolean; group?: string; children: ReactNode };

/** 选项保留 JSX 的条件与列表表达方式，由 Select 统一绘制。 */
const Option: (props: OptionProps) => null = () => null;

function collectOptions(children: ReactNode): OptionProps[] {
  return Children.toArray(children).flatMap(child => {
    if (!isValidElement<OptionProps>(child)) return [];
    if (child.type === Fragment) return collectOptions(child.props.children);
    return child.type === Option ? [child.props] : [];
  });
}

type SelectProps = Pick<AriaAttributes, 'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-required'> & {
  children: ReactNode;
  className?: string;
  valueLabel?: ReactNode;
  name?: string;
  id?: string;
  disabled?: boolean;
  required?: boolean;
} & ({
  multiple?: false;
  value?: string | number;
  defaultValue?: string | number;
  onValueChange?: (value: string) => void;
} | {
  multiple: true;
  value?: string[];
  defaultValue?: string[];
  onValueChange?: (value: string[]) => void;
});

/** 焦点始终留在触发器，浮层用 top layer 跨过滚动容器和弹窗裁切。 */
export function Select({
  children, value, defaultValue, onValueChange, multiple, className = '', valueLabel, name, id, disabled, required, ...aria
}: SelectProps) {
  const listId = useId();
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLSpanElement>(null);
  const options = collectOptions(children);
  const supportsPopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
  const [uncontrolled, setUncontrolled] = useState(defaultValue);
  const current = value ?? uncontrolled;
  const selected = options.findIndex(option => String(option.value) === String(current));
  const selectedIndex = selected >= 0 ? selected : options.findIndex(option => !option.disabled);
  const selections = multiple
    ? options.filter(option => Array.isArray(current) && current.includes(String(option.value)))
    : selectedIndex < 0 ? [] : [options[selectedIndex]];
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState(-1);
  const [invalid, setInvalid] = useState(false);
  const [popupHost, setPopupHost] = useState<HTMLElement>();
  const open = expanded && !disabled;
  const initialIndex = multiple ? options.findIndex(option => !option.disabled) : selectedIndex;
  const filled = selections.some(option => String(option.value) !== '');

  useEffect(() => {
    const form = trigger.current?.form;
    const reset = () => setUncontrolled(defaultValue);
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, [defaultValue]);

  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = trigger.current;
    if (!popup || !anchor) return;
    if (!open) {
      if (!supportsPopover || !popup.matches(':popover-open')) return;
      const timeout = window.setTimeout(() => popup.hidePopover(), 200);
      return () => window.clearTimeout(timeout);
    }
    const place = (event?: Event) => {
      if (event?.target === popup) return;
      const rect = anchor.getBoundingClientRect();
      popup.style.minWidth = `${Math.min(rect.width, window.innerWidth - 16)}px`;
      const width = Math.min(Math.max(rect.width, popup.offsetWidth), window.innerWidth - 16);
      popup.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      const maximumHeight = 252;
      popup.style.maxHeight = `${maximumHeight}px`;
      const natural = Math.min(maximumHeight, popup.scrollHeight);
      const above = rect.top - 14;
      const below = window.innerHeight - rect.bottom - 14;
      const opensAbove = natural > below && above > below;
      popup.dataset.placement = opensAbove ? 'above' : 'below';
      popup.style.maxHeight = `${Math.max(0, Math.min(maximumHeight, opensAbove ? above : below))}px`;
      popup.style.top = `${opensAbove ? rect.top - popup.offsetHeight - 6 : rect.bottom + 6}px`;
    };
    if (supportsPopover && !popup.matches(':popover-open')) popup.showPopover();
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, popupHost, supportsPopover, children]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !menu.current?.contains(event.target)) {
        setExpanded(false);
      }
    };
    // 滚动条可能让触发器暂时失焦。等焦点确实移到浮层外部再关闭。
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  useEffect(() => {
    if (open && active >= 0) menu.current?.ownerDocument.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, listId, open]);

  function choose(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    const next = String(option.value);
    setInvalid(false);
    if (multiple) {
      const values = new Set(Array.isArray(current) ? current : []);
      if (values.has(next)) values.delete(next);
      else values.add(next);
      const ordered = options.filter(option => values.has(String(option.value))).map(option => String(option.value));
      if (value === undefined) setUncontrolled(ordered);
      onValueChange?.(ordered);
      return;
    }
    setExpanded(false);
    if (value === undefined) setUncontrolled(next);
    if (selected !== index || String(current) !== next) onValueChange?.(next);
  }

  function openMenu(button: HTMLButtonElement) {
    setPopupHost(button.closest('dialog') ?? button.ownerDocument.body);
    setActive(initialIndex);
    setExpanded(true);
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Tab') {
      setExpanded(false);
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openMenu(event.currentTarget);
        return;
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      let next = active + step;
      while (options[next]?.disabled) next += step;
      if (options[next]) setActive(next);
      return;
    }
    if (open && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      choose(active);
    }
  }

  const groups: { name?: string; entries: { option: OptionProps; index: number }[] }[] = [];
  options.forEach((option, index) => {
    const last = groups.at(-1);
    if (last && last.name === option.group) last.entries.push({ option, index });
    else groups.push({ name: option.group, entries: [{ option, index }] });
  });

  function renderOption({ option, index }: { option: OptionProps; index: number }) {
    return <span key={`${option.value}-${index}`} id={`${listId}-${index}`}
      role="option" data-value={option.value} aria-selected={selections.includes(option)} aria-disabled={option.disabled || undefined}
      className="ui-select-option" data-active={index === active}
      onPointerDown={event => event.preventDefault()}
      onClick={event => { event.preventDefault(); choose(index); }}>
      <span className="min-w-0 break-words">{option.children}</span>
      {selections.includes(option) && <Check size={14} className="shrink-0 text-brand" aria-hidden="true" />}
    </span>;
  }

  return <span ref={root} className={`ui-select ${className}`} data-open={open}>
    {name && selections.filter(option => !option.disabled).map(option =>
      <input key={option.value} type="hidden" name={name} value={option.value} disabled={disabled} />)}
    <button {...aria} ref={trigger} id={id} type="button" role="combobox" className="ui-select-trigger"
      disabled={disabled} aria-expanded={open} aria-controls={listId}
      data-value={multiple ? undefined : selections[0]?.value}
      aria-required={required || aria['aria-required']} aria-invalid={invalid && !filled || undefined}
      aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
      onKeyDown={keyDown}
      onClick={event => {
        if (open) setExpanded(false);
        else openMenu(event.currentTarget);
      }}>
      <span className="min-w-0 truncate">{valueLabel ?? (selections.length
        ? selections.map(option => option.children).reduce((label, entry) => <>{label}、{entry}</>)
        : '请选择')}</span>
      <ChevronDown className="ui-select-chevron" strokeWidth={1.8} aria-hidden="true" />
    </button>
    {required && <input className="sr-only" tabIndex={-1} aria-hidden="true" required disabled={disabled}
      value={filled ? 'selected' : ''} onChange={() => undefined} onInvalid={event => {
        event.preventDefault();
        setInvalid(true);
        trigger.current?.focus();
      }} />}
    {invalid && !filled && <span className="block text-xs text-[#a03e36]" role="alert">请选择一项。</span>}
    {popupHost && createPortal(<span ref={menu} id={listId} role="listbox" aria-multiselectable={multiple}
      aria-hidden={!open} inert={!open} popover={supportsPopover ? 'manual' : undefined}
      className="ui-select-menu scrollbar-subtle" data-open={open}>
      {groups.map(({ name, entries }) => name
        ? <span role="group" aria-label={name} key={entries[0].index} className="block border-line [&+&]:mt-1 [&+&]:border-t [&+&]:pt-1">
            <span aria-hidden="true" className="block px-2.5 py-1 text-[11px] font-semibold text-muted">{name}</span>
            {entries.map(renderOption)}
          </span>
        : entries.map(renderOption))}
    </span>, popupHost)}
  </span>;
}

Select.Option = Option;
