import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeftRight, Clock, Check, ChevronDown, ChevronRight, Copy, FileText, GitFork, Globe2, Pencil, Search, Terminal, Users } from 'lucide-react';
import { Image as ImageIcon } from 'lucide-react';
import { ResearchPlanInlineCard } from '../../research/ResearchPlanProposal';
import { EditorImages, Gallery } from '../images/ImageViews';
import { useImageEditor } from '../images/useImageEditor';
import { safeImageEndpoint, type DraftImage, type VisionLimits } from '../images/attachments';
import { filePreview, screenshotPreview, type OpenPreview, type PreviewTabSpec } from '../preview/spec';
import { Link } from 'react-router-dom';
import { Button } from '../../../shared/ui/Button';
import { Markdown, type OpenMarkdownFile } from '../../../shared/ui/components';
import { toolLabel } from '../../../shared/toolLabels';
import type { Message } from '../../../shared/types/types';
import type { ThreadItem, ThreadTurn } from './threadStore';

const reasons:Record<string,string>={timeout:'上游响应超时',connection:'上游连接异常',upstream_5xx:'上游服务异常',rate_limit:'上游请求受限',stream_interrupted:'响应流中断'}
const miniButton = 'inline-flex h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-transparent px-1.5 text-muted hover:bg-[#f3f4f6] hover:text-ink hover:no-underline disabled:opacity-45';
const timeLabel = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const datePart = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === new Date().getFullYear()
    ? `${datePart} ${hh}:${mm}`
    : `${date.getFullYear()}年${datePart} ${hh}:${mm}`;
};
type EditMessage = (id: string, text: string, images?:DraftImage[]) => Promise<void>;
export type TurnContent = Pick<ThreadTurn, 'id' | 'request_key' | 'status' | 'cancel_requested' | 'outcome' |
  'created_at' | 'finished_at' | 'stop_reason' | 'output_counts' | 'user_message' | 'items'> & { kind?: ThreadTurn['kind'] };

function CopyButton({ text, label, className = miniButton }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(0), 1500);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  return <button type="button" className={className} title={label} aria-label={label}
    onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied((count) => count + 1);
      } catch { setCopied(0); }
    }}>{copied ? <Check size={14} className="text-brand" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>;
}

function UserBubble({ message, anchor, pending = false, onOpenFile, onEdit, vision }: {
  message: Pick<Message, 'content' | 'id' | 'created_at' | 'attachments'>; vision?:VisionLimits;
  anchor: string | null; pending?: boolean; onOpenFile?: OpenMarkdownFile; onEdit?: EditMessage;
}) {
  const [edit, setEdit] = useState<string>();
  const [sending, setSending] = useState(false);
  const [images,setImages]=useState<DraftImage[]>([]);
  const editor=useImageEditor({value:images,change:setImages,scope:message.id+':'+(edit===undefined?'read':'edit'),limits:vision,locked:sending,transient:true});
  const blocked=(!edit?.trim()&&!images.length)||editor.busy||(!editor.supported&&!!images.length);
  const mini = 'grid size-6 cursor-pointer place-items-center rounded-md border border-transparent text-muted hover:border-line hover:bg-canvas hover:text-ink';
  return <article className="message user group flex flex-col items-end gap-1" data-message-id={message.id}
    aria-label={anchor === message.id ? '搜索命中的消息' : undefined}>
    {edit !== undefined ? <form {...editor.dragProps} className="relative w-[min(640px,94%)] space-y-2.5 rounded-2xl border border-line bg-white px-3.5 py-3 shadow-sm"
      onSubmit={async (event) => {
        event.preventDefault();
        if (blocked || !onEdit || sending) return;
        setSending(true);
        try { await onEdit(message.id, edit.trim(), images); setEdit(undefined); }
        catch { /* 保留文本，操作错误由会话输入区展示。 */ }
        finally { setSending(false); }
      }}>
      <EditorImages editor={editor} inline/>
      <textarea onPaste={editor.paste} autoFocus aria-label="编辑消息" value={edit} disabled={sending}
        className="min-h-[68px] w-full resize-y border-0 p-0 text-sm focus:outline-none"
        onChange={(event) => setEdit(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape' && !sending) setEdit(undefined); }} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-muted">基于此处之前的对话创建分支</span>
        <div className="ml-auto flex gap-1.5">
          <Button type="button" compact variant="secondary" disabled={sending} onClick={() => setEdit(undefined)}>取消</Button>
          <Button type="submit" compact disabled={sending || blocked}>发送</Button>
        </div>
      </div>
    </form> : <>
      <div className={`max-w-[82%] rounded-[20px] border px-4 py-2.5 text-sm leading-relaxed text-ink [overflow-wrap:anywhere] max-md:max-w-[92%] max-md:px-3.5 max-md:py-2 [&_.markdown]:text-sm [&_.markdown_p:last-child]:mb-0 ${pending ? 'border-dashed border-[#cde0d8] bg-[#eef5f2]' : 'border-line bg-[#fafafa] shadow-[0_1px_2px_rgba(15,23,42,0.03)]'}`}>
        <Gallery items={message.attachments??[]} noText={!message.content}/>
        {message.content&&<Markdown text={message.content} onOpenFile={onOpenFile} />}
      </div>
      <div className="flex items-center gap-1.5 pr-1 text-[11px] text-muted">
        {pending && <span>等待当前步骤完成…</span>}
        <span className="inline-flex items-center gap-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100">
          {message.created_at && <time dateTime={message.created_at}>{timeLabel(message.created_at)}</time>}
          <CopyButton text={message.content} label="复制消息" className={mini} />
          {onEdit && !pending && <button type="button" className={mini} title="编辑并从此重发" aria-label="编辑并从此重发"
            onClick={() => {setImages((message.attachments??[]).map(item=>({...item,borrowed:true})));setEdit(message.content);}}><Pencil size={14} aria-hidden="true" /></button>}
        </span>
      </div>
    </>}
  </article>;
}

const itemStatus: Record<string, string> = {
  completed: '完成', running: '运行中', active: '运行中', started: '运行中', failed: '失败',
  error: '失败', skipped: '已跳过', cancelled: '已取消', replayed: '已复用', waiting_approval: '等待批准',
};
function display(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value, null, 2); }

const processKinds = new Set<ThreadItem['kind']>(['reasoning', 'tool_call', 'subagent']);
const liveStatuses = new Set(['running', 'active', 'started']);
const failedStatuses = new Set(['failed', 'error']);

function groupTimeline(items: ThreadItem[]) {
  const parts: (ThreadItem | ThreadItem[])[] = [];
  for (const item of items) {
    if (processKinds.has(item.kind)) {
      const previous = parts.at(-1);
      if (Array.isArray(previous)) previous.push(item);
      else parts.push([item]);
    } else if (item.kind !== 'steer' || item.status !== 'stale') {
      parts.push(item);
    }
  }
  return parts;
}

function imageReceipt(raw:unknown) {
  try{const data=typeof raw==='string'?JSON.parse(raw):raw;
    if(!data||typeof data!=='object'||data.status!=='ok'||!safeImageEndpoint(data.preview_url))return;
    return {endpoint:data.preview_url as string,filename:typeof data.filename==='string'?data.filename:'图片',
      width:Number(data.width)||0,height:Number(data.height)||0,bytes_size:Number(data.bytes_size)||0};
  }catch{return;}
}
function receiptPreview(image: NonNullable<ReturnType<typeof imageReceipt>>): PreviewTabSpec {
  const { endpoint, filename, width, height, bytes_size } = image;
  const file = filePreview(endpoint, filename);
  const capture = capturePreview(endpoint);
  return { ...(file?.kind === 'image' ? file : capture ?? {
    id: 'image:' + endpoint, label: filename, kind: 'image', endpoint, fullUrl: '',
  }), fromInspect: true, filename, width, height, bytes_size };
}
function capturePreview(endpoint: string) {
  const match = endpoint.match(/^\/api\/runs\/([\w-]+)\/artifacts\/([\w-]+)\/image$/);
  return match ? screenshotPreview(match[1], match[2]) : undefined;
}
function TraceItem({ item,onOpenPreview }: { item: ThreadItem;onOpenPreview?:OpenPreview }) {
  const [open, setOpen] = useState(false);
  const Arrow = open ? ChevronDown : ChevronRight;
  const rawName = item.name ?? '';
  const name = toolLabel(rawName, item.kind === 'subagent' ? '子任务' : '工具调用');
  const image=rawName==='inspect_image'&&item.status==='completed'?imageReceipt(item.result):undefined;
  const inspected = image ? receiptPreview(image) : undefined;
  const captureEndpoint = item.capture?.image_url;
  const capture = safeImageEndpoint(captureEndpoint)
    ? capturePreview(captureEndpoint) ?? {id:'image:'+captureEndpoint,label:'网页截图',kind:'image' as const,endpoint:captureEndpoint,fullUrl:'',filename:'网页截图.png'}
    : undefined;
  const Icon = rawName==='inspect_image'?ImageIcon:item.kind === 'subagent' ? Users : rawName.includes('search') ? Search :
    rawName.includes('browser') ? Globe2 : /shell|exec|command/.test(rawName) ? Terminal : FileText;
  const failed = failedStatuses.has(item.status ?? '');
  const running = liveStatuses.has(item.status ?? '');
  const time = item.duration_ms === undefined ? '' : ' · ' + (item.duration_ms / 1000).toFixed(2) + 's';
  const details = [item.arguments, item.result ?? item.content].filter((value) => value !== undefined).map(display).join('\n');
  return <div data-item-id={item.id} className="flex flex-col gap-[5px]">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full cursor-pointer items-center gap-[7px] rounded-[7px] px-1 py-1 pr-2 text-left text-[12.5px] text-control hover:bg-canvas aria-expanded:bg-canvas">
      <Icon size={14} className="shrink-0 text-muted" aria-hidden="true" />
      <span className="min-w-0 truncate font-medium">{name}</span>
      <span className="min-w-0 flex-1 truncate text-muted">{item.summary}</span>
      <span className={`inline-flex shrink-0 items-center gap-1 text-[11.5px] tabular-nums ${failed ? 'font-medium text-danger' : running ? 'text-brand' : 'text-[#9ca3af]'}`}>
        {running && <span className="size-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />}
        {itemStatus[item.status ?? ''] ?? '完成'}{time}<Arrow size={14} aria-hidden="true" />
      </span>
    </button>
    {image&&inspected&&<div className="ml-[18px] flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted"><span className="[overflow-wrap:anywhere]">{image.filename}</span><a href={inspected.fullUrl || image.endpoint} className="inline-obj-link" onClick={e=>{if(!onOpenPreview||e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();onOpenPreview(inspected,e.currentTarget);}}>查看原图 ↗</a></div>}
    {open && <div className={`ml-[18px] overflow-hidden rounded-[10px] border ${failed ? 'border-[#f3c8c4] bg-[#fdf2f2]' : 'border-line bg-canvas'}`}>
      <div className={`flex items-center justify-between gap-2 border-b px-2.5 py-1.5 text-[11.5px] ${failed ? 'border-[#f3c8c4] bg-[#fbe5e4] text-danger' : 'border-line bg-[#f3f4f6] text-muted'}`}>
        <span className="min-w-0">调用入参 / 返回摘要 {rawName && <code className="ml-1 rounded bg-white/70 px-1 font-mono text-muted [overflow-wrap:anywhere]">{rawName}</code>}</span>
        {details && <CopyButton text={details} label="复制工具结果" className={miniButton + ' !h-[22px]'} />}
      </div>
      {details ? <pre className="m-0 max-h-[150px] overflow-auto whitespace-pre-wrap px-[11px] py-[9px] font-mono text-[11.5px] leading-relaxed text-control [overflow-wrap:anywhere]">{details}</pre>
        : running && <p className="m-0 px-[11px] py-[9px] text-[11.5px] text-muted">等待工具返回…</p>}
      {capture && <div className="flex flex-wrap justify-between gap-2 border-t border-line bg-white px-[11px] py-1.5 text-[11.5px]">
        <span className="text-muted">已归档浏览器截图</span>
        <a className="text-brand" href={capture.fullUrl || capture.endpoint} target="_blank" rel="noreferrer" onClick={e=>{if(!onOpenPreview||e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();onOpenPreview(capture,e.currentTarget);}}>查看浏览器截图 ↗</a>
      </div>}
    </div>}
  </div>;
}

function ProcessGroup({ items, running,onOpenPreview }: { items: ThreadItem[]; running: boolean;onOpenPreview?:OpenPreview }) {
  const [open, setOpen] = useState(false);
  const tools = items.filter(({ kind }) => kind !== 'reasoning');
  const failures = tools.filter(({ status }) => failedStatuses.has(status ?? '')).length;
  const activeTool = [...tools].reverse().find(({ status }) => liveStatuses.has(status ?? ''));
  const elapsed = items.reduce((total, item) => total + (item.duration_ms ?? 0), 0);
  const firstTime = Date.parse(items[0].created_at ?? '');
  const lastItem = items[items.length - 1];
  const lastTime = Date.parse(lastItem.created_at ?? '') + (lastItem.duration_ms ?? 0);
  const seconds = Math.round(Math.max(elapsed, Number.isFinite(lastTime - firstTime) ? lastTime - firstTime : 0) / 1000);
  const Arrow = open ? ChevronDown : ChevronRight;
  const runningLabel = activeTool?.kind === 'subagent'
    ? '思考中 · 正在执行子任务…'
    : activeTool?.name
      ? '思考中 · 正在' + toolLabel(activeTool.name) + '…'
      : '思考中';
  return <div className="flex flex-col gap-1.5">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 self-start rounded-[7px] py-[3px] pr-1.5 pl-0.5 text-left text-[12.5px] font-medium text-muted hover:bg-canvas hover:text-ink">
      {running && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-brand motion-reduce:animate-none" />}
      <span className="min-w-0 truncate">{running ? runningLabel :
        (seconds > 0 ? `已思考 ${seconds} 秒` : '已思考') + (tools.length ? ` · ${tools.length} 个步骤` : '')}
        {failures > 0 && `（${failures} 项失败）`}</span>
      <Arrow size={14} className="shrink-0" aria-hidden="true" />
    </button>
    {open && <div className="flex flex-col gap-[7px] pl-1.5">
      {items.map((item) => item.kind === 'reasoning'
        ? item.content && <p key={item.id} data-item-id={item.id} className="m-0 whitespace-pre-wrap text-[13px] leading-[1.72] text-muted [overflow-wrap:anywhere]">{item.content}</p>
        : <TraceItem key={item.id} item={item} onOpenPreview={onOpenPreview} />)}
    </div>}
  </div>;
}

/** 时间线条目和展开状态的身份来自持久 ID，结束事件只补齐对应条目。 */
export function TurnView({ turn, activePlanQuestionId, onOpenPlanDoc, anchor, onOpenFile, onEdit, onFork, vision,onOpenPreview,detailsState, forkBusy, forkError, footer }: {
  vision?:VisionLimits;onOpenPreview?:OpenPreview;
  activePlanQuestionId?: string | null;
  onOpenPlanDoc?: () => void;
  turn: TurnContent; anchor: string | null; onEdit?: EditMessage;
  onOpenFile?: OpenMarkdownFile;
  onFork: (id: string) => Promise<void>; detailsState?: unknown; forkBusy: boolean;
  footer?: ReactNode;
  forkError?: { id: string; message: string };
}) {
  const answer = [...turn.items].reverse().find((item) => item.kind === 'assistant_text' && item.message_id);
  const inProgress = ['running', 'waiting_children'].includes(turn.status) && !turn.cancel_requested;
  const waiting = turn.status === 'waiting_input' || (turn.status === 'interrupted' && turn.outcome?.kind === 'waiting_approval');
  const finished = !waiting && ['completed', 'cancelled', 'failed', 'interrupted', 'budget_exhausted'].includes(turn.status);
  const stopReason = !waiting && ['cancelled', 'failed', 'budget_exhausted', 'interrupted'].includes(turn.status) && turn.stop_reason;
  const status = inProgress ? '处理中…' : waiting ? '等待你的确认' : turn.status === 'paused' ? '已暂停'
    : turn.status === 'interrupted' ? (turn.stop_reason?.startsWith('服务重启') ? '服务重启已中断' : '已中断')
    : turn.status === 'budget_exhausted' ? '预算已用尽' : turn.status === 'failed' ? '执行失败'
    : turn.status === 'cancelled' ? '已停止' : '';
  const parts = groupTimeline(turn.items.filter(item=>item.kind!=='model_resilience'||item.to_model||(inProgress&&item.status==='running')));
  const activePart = [...parts].reverse().find((item) => Array.isArray(item) || item.kind !== 'steer' || item.status !== 'pending');
  const time = turn.finished_at ?? turn.created_at;
  const silentStart = turn.kind === 'research_start' && turn.status === 'completed'
    && !turn.items.length && !turn.stop_reason && !turn.outcome?.message;
  return <section className="flex flex-col gap-2.5" data-turn-id={turn.id}>
    {turn.user_message && <UserBubble vision={vision} message={turn.user_message} anchor={anchor} onOpenFile={onOpenFile}
      onEdit={turn.status === 'optimistic' ? undefined : onEdit} />}
    {!silentStart && <div className="group/reply flex flex-col gap-[9px] pl-0.5">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold text-brand">研发助手</span>
        {status && <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted">
          {inProgress && <span className="size-1.5 animate-pulse rounded-full bg-current" />}{status}
        </span>}
      </div>
      {turn.status === 'queued' && <p className="m-0 flex items-center gap-2 text-[12.5px] text-muted">
        <span className="size-1.5 animate-pulse rounded-full bg-current" />另一个任务正在执行，当前消息排队等待中…
      </p>}
      {parts.map((item) => {
        if (Array.isArray(item)) return <ProcessGroup key={item[0].id} items={item}
          onOpenPreview={onOpenPreview} running={inProgress && item === activePart} />;
        if (item.kind === 'plan_proposal') {
          // 流先推送历史项，再撤下待批问题。两次通知之间仍只展示待批卡。
          if (!item.request || (item.question_id && item.question_id === activePlanQuestionId)) return null;
          // 抵消回复正文的 pl-0.5，和外层待批卡共用同一左边界。
          return <div key={item.id} data-item-id={item.id} className="-ml-0.5 min-w-0">
            <ResearchPlanInlineCard
              question={{ id: item.question_id ?? item.id, run_id: turn.id, revision: 0,
                kind: 'research_plan', request: item.request }}
              resolution={{ answer: item.answer, resolvedAt: item.resolved_at }}
              onOpenPlanDoc={onOpenPlanDoc} />
          </div>;
        }
        if(item.kind==='model_resilience'){
          const retry=item.status==='running'
          const Icon=retry?Clock:ArrowLeftRight
          return <div key={item.id} role="status" data-item-id={item.id} className={'inline-flex max-w-full items-start gap-2 self-start rounded-[10px] border px-3 py-2 text-[12.5px] leading-relaxed tabular-nums [overflow-wrap:anywhere] '+(retry?'border-[#fde68a] bg-[#fef3c7] text-[#b45309]':'border-line bg-canvas text-control')}>
            <Icon size={15} className="mt-0.5 shrink-0"/>
            {retry?<span>模型服务繁忙（{reasons[item.reason??'']??item.reason}），正在等待 {item.delay_seconds?.toFixed(1)} 秒后进行第 {item.attempt} / {item.max_attempts} 次尝试… 可点右下角停止按钮中断。</span>
            :<span>主模型 <code>{item.from_model}</code> 连续繁忙，已切换至备用模型 <code>{item.to_model}</code> 继续生成</span>}
          </div>
        }
        if (item.kind === 'steer' || item.kind === 'user_message') {
          if (item.status === 'stale') return null;
          return <UserBubble key={item.id} vision={vision} message={{ attachments:item.attachments, id: item.message_id ?? item.id, content: item.content ?? '', created_at: item.created_at ?? '' }}
            anchor={anchor} pending={item.status === 'pending'} onEdit={item.message_id ? onEdit : undefined}
            onOpenFile={onOpenFile} />;
        }
        if (item.kind === 'assistant_text' || item.kind === 'turn_attachment') {
          return <article key={item.id} className="text-[14.5px] leading-[1.82] [&_.markdown]:text-[14.5px] [&_.markdown_p:last-child]:mb-0"
            data-item-id={item.id} data-message-id={item.message_id} aria-label={item.message_id && anchor === item.message_id ? '搜索命中的消息' : undefined}>
            <Markdown text={item.content ?? ''} onOpenFile={onOpenFile} />
          </article>;
        }
        return null;
      })}
      {finished && <div className="mt-0.5 flex flex-wrap items-center gap-0.5 text-muted" aria-label="回复操作">
        {answer?.content && <CopyButton text={answer.content} label="复制回复" />}
        {answer?.message_id && <button type="button" className={miniButton} title="分支到新聊天" aria-label="分支到新聊天"
          disabled={forkBusy} onClick={() => void onFork(answer.message_id!)}><GitFork size={14} aria-hidden="true" /></button>}
        <Link to={`/runs/${turn.id}`} state={detailsState}
          className={miniButton + ' text-xs font-medium'}>任务详情</Link>
        {time && <time dateTime={time} className="ml-1 text-[11px] opacity-0 transition-opacity duration-150 group-hover/reply:opacity-100 group-focus-within/reply:opacity-100 max-md:opacity-100">{timeLabel(time)}</time>}
      </div>}
      {footer}
      {stopReason && <p role="status" className="m-0 text-xs text-muted">{stopReason}</p>}
    </div>}
    {forkError && (forkError.id === turn.user_message?.id || turn.items.some(({ message_id }) => message_id === forkError.id))
      && <p role="alert" className="m-0 text-xs text-danger">{forkError.message}</p>}
  </section>;
}
