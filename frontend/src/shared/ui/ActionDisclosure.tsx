import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import { Button } from './Button';

export function MoreActions({ children, label = '更多操作' }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [position,setPosition] = useState({up:false,left:false,shift:0,maxHeight:0});
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    const popup=menu.current, anchor=trigger.current;
    function align(first=false) {
      const m=popup.getBoundingClientRect(), a=anchor.getBoundingClientRect();
      const vw=window.innerWidth, vh=window.innerHeight, h=popup.scrollHeight || m.height;
      const above=a.top-12, below=vh-a.bottom-12;
      const up=first ? m.bottom>vh-8 && (above>=h || above>below) : below<h && above>below;
      const left=first ? m.left<8 : a.right-m.width<8;
      const x=left?a.left:a.right-m.width;
      const shift=Math.max(8-x, Math.min(0,vw-8-x-m.width));
      setPosition({up,left,shift,maxHeight:Math.max(36,up?above:below)});
    }
    align(true);
    const update=()=>align();
    window.addEventListener('resize',update);
    window.addEventListener('scroll',update,true);
    return ()=>{window.removeEventListener('resize',update);window.removeEventListener('scroll',update,true);};
  },[open]);
  useEffect(() => {
    if (!open) return;
    function away(e: PointerEvent) { if (!root.current?.contains(e.target as Node)) setOpen(false); }
    function escape(e: KeyboardEvent) {
      if(e.key!=='Escape' || e.isComposing || e.keyCode===229 || document.querySelector('dialog[open]')) return;
      e.stopPropagation();setOpen(false);trigger.current?.focus();
    }
    document.addEventListener('pointerdown',away); document.addEventListener('keydown',escape);
    return ()=>{document.removeEventListener('pointerdown',away);document.removeEventListener('keydown',escape);};
  },[open]);
  return <div className="relative inline-flex"><div ref={root}>
    <button type="button" ref={trigger} aria-label={label} aria-expanded={open} aria-controls={id}
      className="button button-secondary button-compact min-w-9 max-md:min-h-9" onClick={()=>{
        if(!open)setPosition({up:false,left:false,shift:0,maxHeight:0});
        setOpen(!open);
      }}><Ellipsis size={17}/></button>
    {open && <div ref={menu} role="group" aria-label={label} id={id}
      style={{maxHeight:position.maxHeight||undefined,transform:position.shift?'translateX('+position.shift+'px)':undefined}}
      className={'action-menu absolute z-20 grid min-w-36 max-w-[min(270px,80vw)] gap-1 overflow-y-auto rounded-xl border border-line bg-white p-2 text-sm shadow-lg '+(position.up?'bottom-full mb-1 ':'top-full mt-1 ')+(position.left?'left-0 right-auto':'right-0')}>{children}</div>}
  </div></div>;
}
export function InlineDisclosure({title,children}: {title:string;children:ReactNode}) {
  const [open,show]=useState(false);const id=useId();
  return <section><Button type="button" compact variant="secondary" aria-controls={id} aria-expanded={open} onClick={()=>show(!open)}>{title}</Button>
    {open && <div id={id} className="min-w-0 mt-2 rounded-lg bg-canvas p-3">{children}</div>}</section>;
}
