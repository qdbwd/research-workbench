import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { FlaskConical, Search } from 'lucide-react';
import type { Source } from '../../../shared/types/types';
import { Button } from '../../../shared/ui/Button';
import { PreviewIcon } from './PreviewPane';
import { companionTab, type WorkbenchCatalog, filePreview, previewLabels, sourcePreview, type OpenPreview, type PreviewTabSpec } from './spec';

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

export function MaterialCatalog({ root, materials, openPreview, count, back, featured, spaces }: WorkbenchCatalog & {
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
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-[#eef5f2] text-brand"><PreviewIcon tab={item} size={15} /></span>
          <span className="min-w-0"><span className="block truncate text-[13px] font-medium">{item.label}</span>
            <span className="block text-[11.5px] text-muted">{previewLabels[item.kind]} · 点击右侧预览</span></span>
        </button>)}</div>
    </section>;
  }
  const first = group('当前对话窗口提到的资料', mentioned);
  const second = group('当前可用材料', available);
  return <div className="scrollbar-subtle flex min-h-0 flex-col gap-[18px] overflow-auto p-4">
    {count > 0 && <button type="button" onClick={back} className="button button-secondary button-compact self-end">返回已打开标签 ({count})</button>}
    {featured && <section>
      <div className="mb-2 flex justify-between gap-2 text-[11.5px] font-semibold text-muted">
        <span className="shrink-0">当前会话研发任务</span><span className="truncate">分支 {featured.branch}</span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-[13px] py-3">
        <button type="button" onClick={e => openPreview(featured.main, e.currentTarget)}
          className="group flex w-full cursor-pointer items-start gap-[11px] rounded-lg text-left">
          <span className="grid size-[34px] shrink-0 place-items-center rounded-[9px] bg-brand text-white"><FlaskConical size={17} strokeWidth={1.75} /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-semibold text-ink group-hover:text-brand [overflow-wrap:anywhere]">{featured.title}</span>
            <span className="mt-0.5 block text-xs text-control tabular-nums">{featured.description}</span>
          </span>
        </button>
        <div className="flex flex-wrap gap-1.5 md:pl-[45px]">
          {featured.actions.map(({ label, spec }) => <Button key={label} compact variant="secondary" className="h-7 px-2.5 text-xs"
            onClick={e => openPreview(spec, e.currentTarget)}>{label}</Button>)}
        </div>
      </div>
    </section>}
    {spaces && <section>
      <div className="mb-2 flex justify-between text-[11.5px] font-semibold text-muted">
        <span>业务工作台</span><span className="tabular-nums">{spaces.length} 个高频入口</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(160px,100%),1fr))] gap-2">
        {spaces.map(({ space, path, label, description }) => {
          const spec = companionTab(space, path, label);
          return <button type="button" key={space} onClick={e => openPreview(spec, e.currentTarget)}
            className="group flex min-w-0 cursor-pointer flex-col items-start gap-1.5 rounded-[11px] border border-line bg-white px-3 py-[11px] text-left transition-colors duration-150 hover:border-[#cde0d8] hover:bg-[#eef5f2] motion-reduce:transition-none max-md:flex-row max-md:items-center max-md:gap-2.5 max-md:py-2.5">
            <span className="grid size-[30px] shrink-0 place-items-center rounded-lg border border-line bg-canvas text-brand group-hover:border-[#cde0d8] group-hover:bg-white"><PreviewIcon tab={spec} size={16} /></span>
            <span className="min-w-0"><span className="block text-[13px] font-semibold text-ink">{label}</span>
              <span className="block text-[11.5px] leading-[1.4] text-muted">{description}</span></span>
          </button>;
        })}
      </div>
    </section>}
    <div className="-mb-2.5 flex justify-between text-[11.5px] font-semibold text-muted">
      <span>本会话资料与引用</span><span className="tabular-nums">{[...mentioned.values(), ...available.values()].filter(item =>
        (item.label + ' ' + previewLabels[item.kind]).toLowerCase().includes(query.trim().toLowerCase())).length}</span>
    </div>
    <label className="m-0 flex flex-row items-center gap-2 rounded-[10px] border border-line bg-canvas px-[11px] py-[7px] focus-within:border-[#cde0d8] focus-within:bg-white">
      <Search size={15} className="shrink-0 text-muted" />
      <input autoFocus={!spaces} aria-label="筛选资料" placeholder="筛选本会话资料名称或类型…" className="w-full min-w-0 border-0 bg-transparent p-0 text-[12.5px] outline-none"
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={event => { composing.current = false; setQuery(event.currentTarget.value); }}
        onChange={event => { if (!composing.current) setQuery(event.target.value); }} />
    </label>
    {first}{second}
    {!first && !second && <div className="rounded-xl border border-dashed border-line px-4 py-[26px] text-center text-[12.5px] text-muted">没有匹配的资料，可清空筛选词或点击对话中的引用链接打开预览。</div>}
    <p className="m-0 text-xs text-muted">也可直接点击对话正文中的引用链接，或展开底部产出卡片在右侧打开。</p>
  </div>;
}
