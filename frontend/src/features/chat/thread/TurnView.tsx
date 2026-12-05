import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, GitFork, Pencil } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '../../../shared/ui/Button';
import { Markdown } from '../../../shared/ui/components';
import type { Message } from '../../../shared/types/types';
import { RunOutputSummaryCard } from '../RunOutputSummaryCard';
import type { ThreadItem, ThreadTurn } from './threadStore';

const miniButton = 'grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg border border-line text-control hover:bg-canvas disabled:opacity-45';
const timeLabel = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
type OpenEvidence = (id: string, label: string, trigger: HTMLAnchorElement) => void;
type EditMessage = (id: string, text: string) => Promise<void>;
export type TurnContent = Pick<ThreadTurn, 'id' | 'request_key' | 'status' | 'cancel_requested' | 'outcome' |
  'created_at' | 'finished_at' | 'stop_reason' | 'output_counts' | 'user_message' | 'items'>;

function CopyButton({ text, label, className = miniButton }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className={className} title={label} aria-label={label}
    onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
      } catch { setCopied(false); }
    }}>{copied ? <Check size={13} className="text-brand" aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}</button>;
}

function UserBubble({ message, anchor, pending = false, onOpenEvidence, onEdit }: {
  message: Pick<Message, 'content' | 'id' | 'created_at'>;
  anchor: string | null; pending?: boolean; onOpenEvidence: OpenEvidence; onEdit?: EditMessage;
}) {
  const [edit, setEdit] = useState<string>();
  const [sending, setSending] = useState(false);
  const mini = 'grid size-6 cursor-pointer place-items-center rounded-md border border-transparent text-muted hover:border-line hover:bg-canvas hover:text-ink';
  return <article className="message user flex flex-col items-end gap-1" data-message-id={message.id}
    aria-label={anchor === message.id ? '搜索命中的消息' : undefined}>
    {edit !== undefined ? <form className="w-[min(640px,94%)] space-y-2.5 rounded-2xl border border-line bg-white px-3.5 py-3 shadow-sm"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!edit.trim() || !onEdit || sending) return;
        setSending(true);
        try { await onEdit(message.id, edit.trim()); setEdit(undefined); }
        catch { /* 保留文本，操作错误由会话输入区展示。 */ }
        finally { setSending(false); }
      }}>
      <textarea autoFocus aria-label="编辑消息" value={edit} disabled={sending}
        className="min-h-[68px] w-full resize-y border-0 p-0 text-sm focus:outline-none"
        onChange={(event) => setEdit(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape' && !sending) setEdit(undefined); }} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-muted">基于此处之前的对话创建分支</span>
        <div className="ml-auto flex gap-1.5">
          <Button type="button" compact variant="secondary" disabled={sending} onClick={() => setEdit(undefined)}>取消</Button>
          <Button type="submit" compact disabled={sending || !edit.trim()}>发送</Button>
        </div>
      </div>
    </form> : <>
      <div className={`max-w-[82%] rounded-[20px] border px-4 py-2.5 text-sm leading-relaxed text-ink [overflow-wrap:anywhere] max-md:max-w-[92%] max-md:px-3.5 max-md:py-2 [&_.markdown]:text-sm [&_.markdown_p:last-child]:mb-0 ${pending ? 'border-dashed border-[#cde0d8] bg-[#eef5f2]' : 'border-line bg-[#fafafa] shadow-[0_1px_2px_rgba(15,23,42,0.03)]'}`}>
        <Markdown text={message.content} onOpenEvidence={onOpenEvidence} />
      </div>
      <div className="flex items-center gap-1.5 pr-1 text-[11px] text-muted">
        {pending && <span>等待当前步骤完成…</span>}
        {message.created_at && <time dateTime={message.created_at}>{timeLabel(message.created_at)}</time>}
        <CopyButton text={message.content} label="复制消息" className={mini} />
        {onEdit && !pending && <button type="button" className={mini} title="编辑并从此重发" aria-label="编辑并从此重发"
          onClick={() => setEdit(message.content)}><Pencil size={13} aria-hidden="true" /></button>}
      </div>
    </>}
  </article>;
}

const itemStatus: Record<string, string> = {
  completed: '完成', running: '运行中', active: '运行中', started: '运行中', failed: '失败',
  error: '失败', skipped: '已跳过', cancelled: '已取消', replayed: '已复用', waiting_approval: '等待批准',
};
function display(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value, null, 2); }

function TraceItem({ item }: { item: ThreadItem }) {
  const [open, setOpen] = useState(false);
  const Arrow = open ? ChevronDown : ChevronRight;
  if (item.kind === 'reasoning') {
    return <div className="flex flex-col gap-1" data-item-id={item.id}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex cursor-pointer items-center gap-1.5 self-start rounded-md px-1.5 py-0.5 text-xs font-medium text-control hover:bg-canvas">
        <Arrow size={14} aria-hidden="true" />思考过程{['running', 'active', 'started'].includes(item.status ?? '') ? ' · 思考中…' : ''}
      </button>
      {open && <div className="ml-2 max-h-40 overflow-auto whitespace-pre-wrap border-l-2 border-[#cde0d8] px-3 py-1.5 text-xs leading-relaxed text-control">{item.content}</div>}
    </div>;
  }
  const status = itemStatus[item.status ?? ''] ?? '完成';
  const name = item.name === 'ask_clarification' ? '补问' : item.name ?? (item.kind === 'subagent' ? '子任务' : '工具调用');
  const time = item.duration_ms === undefined ? '' : ' · ' + (item.duration_ms / 1000).toFixed(2) + 's';
  return <div data-item-id={item.id} className={`overflow-hidden rounded-[10px] border border-line ${item.status === 'skipped' ? 'border-dashed bg-[#fafafa]' : 'bg-white'}`}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full cursor-pointer items-center justify-between gap-2 px-[11px] py-[7px] text-left text-[12.5px] text-ink hover:bg-canvas">
      <span className="flex min-w-0 items-center gap-1.5">
        <Arrow size={14} className="shrink-0" aria-hidden="true" />
        <strong className="truncate font-semibold">{name}</strong>
        {item.summary && <span className="truncate text-xs text-muted">{item.summary}</span>}
      </span>
      <span className="shrink-0 rounded-full border border-line bg-canvas px-2 py-0.5 text-[11px] text-control">{status}{time}</span>
    </button>
    {open && <div className="max-h-[140px] overflow-auto whitespace-pre-wrap border-t border-line bg-canvas px-[11px] py-2 font-mono text-[11.5px] text-control [overflow-wrap:anywhere]">
      {item.arguments !== undefined && <div>{display(item.arguments)}</div>}
      {(item.result ?? item.content) !== undefined && <div>{display(item.result ?? item.content)}</div>}
      {item.capture?.image_url && <a href={item.capture.image_url} target="_blank" rel="noreferrer">查看浏览器截图</a>}
    </div>}
  </div>;
}

/** 时间线条目和展开状态的身份来自持久 ID，结束事件只补齐对应条目。 */
export function TurnView({ turn, anchor, onOpenEvidence, onEdit, onFork, detailsState, forkBusy, forkError }: {
  turn: TurnContent; anchor: string | null; onOpenEvidence: OpenEvidence; onEdit?: EditMessage;
  onFork: (id: string) => Promise<void>; detailsState?: unknown; forkBusy: boolean;
  forkError?: { id: string; message: string };
}) {
  const answer = [...turn.items].reverse().find((item) => item.kind === 'assistant_text' && !item.aborted && item.message_id);
  const inProgress = turn.status === 'running' && !turn.cancel_requested;
  const waiting = turn.status === 'waiting_input' || (turn.status === 'interrupted' && turn.outcome?.kind === 'waiting_approval');
  const finished = !waiting && ['completed', 'cancelled', 'failed', 'interrupted', 'budget_exhausted'].includes(turn.status);
  const stopReason = !waiting && ['failed', 'budget_exhausted', 'interrupted'].includes(turn.status) && turn.stop_reason;
  const status = inProgress ? '处理中…' : waiting ? '等待你的确认' : turn.status === 'paused' ? '已暂停'
    : turn.status === 'interrupted' ? (turn.stop_reason?.startsWith('服务重启') ? '服务重启已中断' : '已中断')
    : turn.status === 'budget_exhausted' ? '预算已用尽' : turn.status === 'failed' ? '执行失败'
    : turn.status === 'cancelled' ? '已停止' : '';
  const time = turn.finished_at ?? turn.created_at;
  return <section className="flex flex-col gap-2.5" data-turn-id={turn.id}>
    {turn.user_message && <UserBubble message={turn.user_message} anchor={anchor} onOpenEvidence={onOpenEvidence}
      onEdit={turn.status === 'optimistic' ? undefined : onEdit} />}
    <div className="flex flex-col gap-[9px] pl-0.5">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold text-brand">研发助手</span>
        {status && <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
          {inProgress && <span className="size-1.5 animate-pulse rounded-full bg-current" />}{status}
        </span>}
      </div>
      {turn.status === 'queued' && <p className="m-0 flex items-center gap-2 text-[12.5px] text-muted">
        <span className="size-1.5 animate-pulse rounded-full bg-current" />另一个任务正在执行，当前消息排队等待中…
      </p>}
      {turn.items.map((item) => {
        if (item.kind === 'reasoning' && !item.content) return null;
        if (item.kind === 'steer' || item.kind === 'user_message') {
          if (item.status === 'stale') return null;
          return <UserBubble key={item.id} message={{ id: item.message_id ?? item.id, content: item.content ?? '', created_at: item.created_at ?? '' }}
            anchor={anchor} pending={item.status === 'pending'} onEdit={item.message_id ? onEdit : undefined} onOpenEvidence={onOpenEvidence} />;
        }
        if (item.kind === 'assistant_text' || item.kind === 'turn_attachment') {
          return <article key={item.id} className="text-sm leading-[1.75] [&_.markdown]:text-sm [&_.markdown_p:last-child]:mb-0"
            data-item-id={item.id} data-message-id={item.message_id} aria-label={item.message_id && anchor === item.message_id ? '搜索命中的消息' : undefined}>
            <Markdown text={item.content ?? ''} onOpenEvidence={onOpenEvidence} />
            {item.aborted && <span className="mt-1.5 inline-block rounded-lg border border-line bg-canvas px-2.5 py-1 text-[11.5px] text-muted">已停止生成 · 此片段未计入后续对话上下文</span>}
          </article>;
        }
        return <TraceItem key={item.id} item={item} />;
      })}
      {finished && <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-muted" aria-label="回复操作">
        {answer?.content && <CopyButton text={answer.content} label="复制回复" />}
        {answer?.message_id && <button type="button" className={miniButton} title="分支到新聊天" aria-label="分支到新聊天"
          disabled={forkBusy} onClick={() => void onFork(answer.message_id!)}><GitFork size={14} aria-hidden="true" /></button>}
        <Link to={`/runs/${turn.id}`} state={detailsState}
          className="inline-flex items-center rounded-full border border-line bg-white px-2.5 py-0.5 text-[11px] font-medium text-control hover:bg-canvas hover:no-underline">任务详情</Link>
        {time && <time dateTime={time} className="ml-1 text-[11px]">{timeLabel(time)}</time>}
      </div>}
      {stopReason && <p role="status" className="m-0 text-xs text-muted">{stopReason}</p>}
      {turn.output_counts && <RunOutputSummaryCard runId={turn.id} counts={turn.output_counts} showDetails={false} />}
      {forkError && (forkError.id === turn.user_message?.id || turn.items.some(({ message_id }) => message_id === forkError.id))
        && <p role="alert" className="m-0 text-xs text-danger">{forkError.message}</p>}
    </div>
  </section>;
}
