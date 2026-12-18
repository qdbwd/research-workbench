import { useState } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, Pencil, Trash2 } from 'lucide-react';
import { Button } from '../../../shared/ui/Button';
import type { QueueItem, ThreadSnapshot } from './threadStore';

export function QueuedMessagesTray({ queue, editing, busy, edit, promote, withdraw, loadMore }: {
  queue: ThreadSnapshot['queue']; editing?: string; busy: boolean;
  edit: (item: QueueItem, position: number) => void;
  promote?: (id: string) => void; withdraw: (id: string) => void; loadMore: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  if (!queue.total) return null;
  const Arrow = expanded ? ChevronDown : ChevronRight;
  const action = 'grid size-7 cursor-pointer place-items-center rounded-lg border border-line bg-white hover:bg-canvas disabled:opacity-45';
  return <section aria-label="待排队消息" className="mb-2 rounded-[14px] border border-line bg-canvas px-2.5 py-[7px]">
    <div className="flex items-center justify-between gap-2 px-0.5">
      <button type="button" className="flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-semibold text-control hover:bg-sidebar"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Arrow size={14} aria-hidden="true" />待执行队列 · 共 {queue.total} 条</button>
      <span className="text-[11.5px] text-muted max-md:hidden">点编辑回填输入框（保持原顺序）</span>
    </div>
    {expanded && <div className="mt-1.5 flex max-h-[150px] flex-col gap-[5px] overflow-y-auto">
      {queue.items.map((item, index) => {
        const label = [item.content, item.attachments?.length ? item.attachments.length + ' 张图片' : ''].filter(Boolean).join(' · ');
        return <div key={item.id} data-queue-id={item.id}
        className={`flex shrink-0 items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-[12.5px] ${editing === item.id ? 'border-brand bg-[#eef5f2]' : 'border-line bg-white'}`}>
        <span className="shrink-0 text-[11px] font-semibold text-muted">#{index + 1}</span>
        <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
        <div className="flex shrink-0 gap-1">
          <button type="button" className={action} title="编辑排队消息" aria-label="编辑排队消息" disabled={busy}
            onClick={() => edit(item, index + 1)}><Pencil size={13} aria-hidden="true" /></button>
          {promote && <button type="button" className={action} title="立即引导当前任务" aria-label="立即引导当前任务" disabled={busy}
            onClick={() => promote(item.id)}><ArrowRight size={14} aria-hidden="true" /></button>}
          <button type="button" className={action + ' border-[#f3c8c4] text-danger'} title="取消排队" aria-label="取消排队" disabled={busy}
            onClick={() => withdraw(item.id)}><Trash2 size={13} aria-hidden="true" /></button>
        </div>
      </div>;})}
      {queue.next_after !== null && <div className="text-center">
        <Button type="button" variant="secondary" compact onClick={loadMore} disabled={busy}>加载更多排队消息</Button>
      </div>}
    </div>}
  </section>;
}
