import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { FileText, Search } from 'lucide-react';
import type { Source } from '../../../shared/types/types';
import { filePreview, previewLabels, sourcePreview, type OpenPreview, type PreviewTabSpec } from './spec';

// 从实际渲染的正文收集链接，跳过代码块、工具过程和未加载的历史消息。
function collectLinks(root: HTMLElement) {
  const links = new Map<string, PreviewTabSpec>();
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('.markdown a[href]')) {
    const href = anchor.getAttribute('href')?.replace(/^\/files\?/, '/api/workspace/preview?');
    const spec = href && filePreview(href, anchor.textContent?.trim() || '资料');
    if (spec && !links.has(spec.id)) links.set(spec.id, spec);
  }
  return links;
}

export function MaterialCatalog({ root, materials, openPreview, count, back }: {
  root: RefObject<HTMLDivElement | null>; materials: Source[]; openPreview: OpenPreview; count: number; back: () => void;
}) {
  const composing = useRef(false);
  const [query, setQuery] = useState('');
  const [mentioned, setMentioned] = useState(new Map<string, PreviewTabSpec>());
  useLayoutEffect(() => {
    const area = root.current;
    if (!area) return;
    let lastSignature: string | null = null;
    const update = () => {
      const next = collectLinks(area);
      const signature = JSON.stringify([...next.values()].map(item => [item.id, item.label]));
      if (signature === lastSignature) return;
      lastSignature = signature;
      setMentioned(next);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(area, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['href'] });
    return () => observer.disconnect();
  }, [root]);

  const available = new Map<string, PreviewTabSpec>();
  for (const source of materials) {
    const spec = sourcePreview(source.id, source.title, '/sources/' + source.id);
    if (!mentioned.has(spec.id)) available.set(spec.id, spec);
  }
  function group(title: string, entries: Map<string, PreviewTabSpec>) {
    const items = [...entries.values()].filter(item =>
      (item.label + ' ' + previewLabels[item.kind]).toLowerCase().includes(query.trim().toLowerCase()));
    if (!items.length) return null;
    return <section>
      <div className="mb-1.5 flex justify-between text-[11.5px] font-semibold text-muted"><span>{title}</span><span>{items.length}</span></div>
      <div className="grid gap-1.5">{items.map(item =>
        <button type="button" key={item.id} onClick={event => openPreview(item, event.currentTarget)}
          className="flex min-w-0 cursor-pointer items-start gap-2.5 rounded-[10px] border border-line bg-white px-[11px] py-[9px] text-left hover:border-[#cde0d8] hover:bg-[#eef5f2]">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-[#eef5f2] text-brand"><FileText size={16} /></span>
          <span className="min-w-0"><span className="block truncate text-[13px] font-medium">{item.label}</span>
            <span className="block text-[11.5px] text-muted">{previewLabels[item.kind]} · 点击右侧预览</span></span>
        </button>)}</div>
    </section>;
  }
  const first = group('当前对话窗口提到的资料', mentioned);
  const second = group('当前可用材料', available);
  return <div className="scrollbar-subtle flex min-h-0 flex-col gap-3.5 overflow-auto px-[18px] py-4">
    {count > 0 && <button type="button" onClick={back} className="button button-secondary button-compact self-end">返回已打开标签 ({count})</button>}
    <label className="m-0 flex flex-row items-center gap-2 rounded-[10px] border border-line bg-canvas px-[11px] py-[7px] focus-within:border-[#cde0d8] focus-within:bg-white">
      <Search size={15} className="shrink-0 text-muted" />
      <input autoFocus aria-label="筛选资料" placeholder="筛选当前资料名称或类型…" className="w-full min-w-0 border-0 bg-transparent p-0 text-[12.5px] outline-none"
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={event => { composing.current = false; setQuery(event.currentTarget.value); }}
        onChange={event => { if (!composing.current) setQuery(event.target.value); }} />
    </label>
    {first}{second}
    {!first && !second && <div className="rounded-xl border border-dashed border-line px-4 py-[26px] text-center text-[12.5px] text-muted">没有匹配的资料，可清空筛选词或点击对话中的引用链接打开预览。</div>}
    <p className="m-0 text-xs text-muted">也可直接点击对话正文中的引用链接，或展开底部产出卡片在右侧打开。</p>
  </div>;
}
