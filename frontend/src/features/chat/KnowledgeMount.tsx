import { useEffect, useId, useRef, useState } from 'react';
import { BookOpen, ChevronDown, X } from 'lucide-react';
import type { Collection, RagScope } from '../tools/retrieval/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';

export type MountProps = {
  scope: RagScope;
  ids: string[];
  groups: Collection[];
  loading?: boolean;
  error?: string;
  trial?: boolean;
  disabled?: boolean;
  onChange: (scope: RagScope, ids: string[]) => void;
};

export function MountedKnowledgeChips({ scope, ids, groups, loading, error, trial, disabled, onChange }: MountProps) {
  if (scope === 'auto' || trial) return null;
  const loaded = !loading && !error;
  const entries = scope === 'all' ? [{ id: '', name: '全库', stale: false }] : ids.map((id) => {
    const matched = groups.find((group) => group.id === id);
    return {
      id,
      name: matched?.name ?? (loaded ? '已失效向量知识库' : '向量知识库'),
      stale: loaded && !matched,
    };
  });
  return <div className="flex min-w-0 flex-wrap gap-[5px]" aria-label="已挂载知识库">
    {entries.map(({ id, name, stale }) => <button key={id} type="button" disabled={disabled}
      title={stale ? '该向量知识库已被删除，点击移除后再发送' : undefined}
      className={`capability-chip cursor-pointer disabled:opacity-50 ${
        stale ? 'border-[#f3c8c4] bg-[#fdf2f2] text-danger' : 'border-[#cde0d8] bg-[#eef5f2] text-brand'
      }`}
      aria-label={`移除挂载 ${name}`} onClick={() => {
        const next = ids.filter((identity) => identity !== id);
        onChange(scope === 'collections' && next.length ? 'collections' : 'auto', scope === 'collections' ? next : []);
      }}>
      <BookOpen size={12} className="shrink-0" /><span className="truncate">{name}</span><X size={12} className="shrink-0" />
    </button>)}
  </div>;
}

export function KnowledgeMount({ scope, ids, groups, loading, error, trial, disabled, onChange }: MountProps) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string[] | null>(null);
  const [query, setQuery] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const visible = open && !trial && !disabled;
  useEffect(() => {
    if (!visible) return;
    function outside(event: PointerEvent) {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [visible]);

  function pick(next: 'auto' | 'all') {
    onChange(next, []);
    setOpen(false);
    trigger.current?.focus();
  }

  function closePicker() {
    setSelection(null);
    requestAnimationFrame(() => {
      // 焦点已移到输入框或其他控件时，关闭弹窗不应把它抢回来。
      if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
    });
  }

  const filtered = groups.filter((group) => group.name.toLowerCase().includes(query.trim().toLowerCase()));
  const menuRow = 'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-[#f3f4f6]';

  return <div ref={box} className="composer-popover-anchor relative min-w-0 shrink-0">
    <button ref={trigger} type="button" aria-label="挂载知识库" aria-expanded={visible} aria-controls={visible ? menuId : undefined}
      title={trial ? '试用会话使用固定资料，无法挂载知识库。' : undefined} disabled={trial || disabled}
      className={`inline-flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-line px-2.5 text-xs font-medium transition-colors max-md:text-[11px] max-[480px]:w-[30px] max-[480px]:p-0
        ${scope !== 'auto' && !trial ? 'bg-[#eef5f2] text-brand hover:bg-[#e2efe9]' : 'bg-transparent text-control hover:bg-[#f3f4f6] hover:text-ink'} disabled:opacity-50`}
      onClick={() => setOpen(!visible)}>
      <BookOpen size={13} className="shrink-0" /><span className="max-[480px]:hidden">向量知识库</span><ChevronDown size={12} className="shrink-0 max-[480px]:hidden" />
    </button>
    {trial && <span className="sr-only">试用会话使用固定资料，无法挂载知识库。</span>}
    {visible && <div id={menuId} role="region" aria-label="知识库挂载范围"
      className="composer-popover absolute bottom-[calc(100%+10px)] left-0 z-20 grid w-[min(306px,calc(100vw-82px))] gap-0.5 rounded-2xl border border-[#e8eaed] bg-white p-1.5 shadow-[0_12px_34px_rgba(15,23,42,0.11)]">
      {([
        ['auto', '按需检索', '需要资料时由 Agent 决定'],
        ['all', '一键挂载全库', '优先检索全部已发布知识与材料'],
      ] as const).map(([mode, label, description]) => {
        const selected = scope === mode;
        return <button key={mode} type="button" aria-pressed={selected}
          className={`${menuRow} ${selected ? 'bg-[#e3f1e8] text-brand' : 'text-ink'}`}
          onClick={() => pick(mode)}>
          <span>
            <strong className="block">{label}</strong>
            <span className="block text-[11px] text-muted">{description}</span>
          </span>
          {selected && <span aria-hidden="true">✓</span>}
        </button>;
      })}
      <div className="my-1 border-t border-line" aria-hidden="true" />
      <button type="button" aria-haspopup="dialog"
        className={`${menuRow} ${scope === 'collections' ? 'bg-[#e3f1e8] text-brand' : 'text-ink'}`}
        onClick={() => {
          setOpen(false);
          setQuery('');
          setSelection(scope === 'collections' ? ids : []);
        }}>
        <span><strong className="block">按向量知识库多选…</strong>
          <span className="block text-[11px] text-muted">打开弹窗搜索与筛选向量知识库</span></span>
        <StatusPill tone={scope === 'collections' ? 'success' : 'neutral'}>已选 {scope === 'collections' ? ids.length : 0}</StatusPill>
      </button>
    </div>}
    {selection && !trial && !disabled && <Dialog title="按向量知识库多选挂载" size="narrow" neutralBackdrop
      onClose={closePicker} footerStart={`已选 ${selection.length} / 10`}
      footer={<>
        <Button type="button" variant="secondary" compact disabled={!filtered.length || selection.length === 10}
          onClick={() => setSelection([...new Set([...selection, ...filtered.map(({ id }) => id)])].slice(0, 10))}>全选</Button>
        <Button type="button" variant="secondary" compact onClick={() => setSelection([])}>清空选择</Button>
        <Button type="button" compact disabled={Boolean((loading || error) && selection.length)}
          onClick={() => {
            const next = selection.filter((id) => groups.some((group) => group.id === id));
            onChange(next.length ? 'collections' : 'auto', next);
            closePicker();
          }}>应用所选向量知识库</Button>
      </>}>
      <input type="search" aria-label="搜索向量知识库名称" placeholder="搜索向量知识库名称…" value={query}
        className="mb-2.5 w-full rounded-lg border border-line bg-white px-3 py-2 text-sm"
        onChange={(event) => setQuery(event.target.value)} />
      <div className="grid gap-2">
        {loading && <p className="m-0 text-xs text-muted">正在读取向量知识库…</p>}
        {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
        {!loading && !error && !groups.length && <p className="m-0 text-xs text-muted">还没有向量知识库。</p>}
        {!loading && !error && groups.length > 0 && !filtered.length && <p className="m-0 text-xs text-muted">没有匹配的向量知识库。</p>}
        {filtered.map((group) => {
          const checked = selection.includes(group.id);
          const ready = group.chunks_total > 0 && group.chunks_embedded >= group.chunks_total;
          return <label key={group.id} className="m-0 flex cursor-pointer flex-row items-center gap-2.5 rounded-xl border border-line bg-canvas px-3 py-2.5 font-normal">
            <input type="checkbox" className="size-4 shrink-0 accent-brand" checked={checked} disabled={!checked && selection.length >= 10}
              onChange={(event) => {
                setSelection(event.target.checked ? [...selection, group.id] : selection.filter((id) => id !== group.id));
              }} />
            <span className="min-w-0 flex-1 break-words text-[13px]"><strong className="block">{group.name}</strong>
              <span className="text-[11.5px] text-muted">{group.asset_count} 篇 · {group.chunks_embedded}/{group.chunks_total} 分块已向量化</span></span>
            <StatusPill tone={ready ? 'success' : group.chunks_total ? 'warning' : 'neutral'}>
              {ready ? '已就绪' : group.chunks_total ? '待向量化' : '无分块'}
            </StatusPill>
          </label>;
        })}
      </div>
    </Dialog>}
  </div>;
}
