import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import { api, messageOf } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { formatDuration } from '../runs/runPresentation';

export type ProcessToolItem = {
  id: string;
  sequence: number;
  name: string;
  display_name: string;
  status: string;
  arg_summary?: string | null;
  error?: string | null;
  duration_ms?: number | null;
  created_at: string;
};

export type ProcessSegment =
  | { kind: 'reasoning'; round: number; text: string; char_count: number }
  | { kind: 'tool_group'; items: ProcessToolItem[] };

export type RunProcessPayload = {
  run_id: string;
  details_available: boolean;
  segments: ProcessSegment[];
  tool_count: number;
  reasoning_chars: number;
  truncated: boolean;
};

type ToolStepDetail = {
  run_id: string;
  tool_call_id: string;
  status: string;
  duration_ms: number | null;
  args: unknown;
  output: unknown;
};

const toolStatusText: Record<string, string> = {
  started: '执行中',
  returned: '已返回',
  replayed: '已复用',
  error: '出错',
  unsettled: '未核对',
};

function formatCompactDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

function summarizeGroup(items: ProcessToolItem[]): string {
  const uniqueNames: string[] = [];
  for (const item of items) {
    if (!uniqueNames.includes(item.display_name)) uniqueNames.push(item.display_name);
    if (uniqueNames.length >= 2) break;
  }
  const head = uniqueNames.join('、') || '执行工具';
  return `${head}（${items.length} 步）`;
}

function formatBlock(value: unknown): string {
  if (value === null || value === undefined) return '（无内容）';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

function ToolGroupDisclosure({
  runId,
  items,
}: {
  runId: string;
  items: ProcessToolItem[];
}) {
  const [open, setOpen] = useState(false);
  const [openToolId, setOpenToolId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, ToolStepDetail>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const errorCount = items.filter((item) => item.status === 'error' || item.status === 'unsettled').length;

  async function toggleStep(item: ProcessToolItem) {
    if (openToolId === item.id) {
      setOpenToolId(null);
      return;
    }
    setOpenToolId(item.id);
    if (details[item.id]) return;
    setLoadingId(item.id);
    setErrors((prev) => ({ ...prev, [item.id]: '' }));
    try {
      const result = await api<ToolStepDetail>(
        `/api/runs/${encodeURIComponent(runId)}/tools/${encodeURIComponent(item.id)}`,
      );
      setDetails((prev) => ({ ...prev, [item.id]: result }));
    } catch (failure) {
      setErrors((prev) => ({ ...prev, [item.id]: messageOf(failure) }));
    } finally {
      setLoadingId((current) => (current === item.id ? null : current));
    }
  }

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 -ml-1.5 text-left text-xs text-muted hover:bg-canvas hover:text-ink"
      >
        <Wrench size={12} className="shrink-0" aria-hidden="true" />
        <span className="truncate font-medium">{summarizeGroup(items)}</span>
        {errorCount > 0 && <span className="shrink-0 text-danger">· {errorCount} 步出错</span>}
        {open ? (
          <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
        )}
      </button>
      {open && (
        <ul className="my-1.5 list-none space-y-1 pl-3" aria-label="执行步骤列表">
          {items.map((item, idx) => {
            const stepOpen = openToolId === item.id;
            const detail = details[item.id];
            const stepError = errors[item.id];
            const isError = item.status === 'error' || item.status === 'unsettled';
            return (
              <li key={item.id} className="min-w-0">
                <button
                  type="button"
                  aria-expanded={stepOpen}
                  onClick={() => void toggleStep(item)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-canvas"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 text-muted">#{idx + 1}</span>
                    <span
                      className={
                        'shrink-0 rounded px-1.5 py-0.5 text-[11px] ' +
                        (isError
                          ? 'bg-[#fdf0ee] text-danger'
                          : 'bg-[#eaf5ee] text-[#216342]')
                      }
                    >
                      {toolStatusText[item.status] ?? item.status}
                    </span>
                    <span className="shrink-0 font-medium text-ink">{item.display_name}</span>
                    {item.arg_summary && (
                      <span className="truncate text-muted">{item.arg_summary}</span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1 text-muted">
                    {item.duration_ms != null && <span>{formatDuration(item.duration_ms)}</span>}
                    {stepOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </span>
                </button>
                {isError && item.error && !stepOpen && (
                  <p className="mt-0.5 mb-1 pl-7 text-[11px] text-danger [overflow-wrap:anywhere]">
                    {item.error}
                  </p>
                )}
                {stepOpen && (
                  <div className="mt-1 mb-2 ml-5 space-y-1.5 rounded-lg border border-line bg-canvas p-2.5 text-[11px]">
                    {loadingId === item.id && <p className="m-0 text-muted">正在加载单步详情…</p>}
                    {stepError && <p className="m-0 text-danger">{stepError}</p>}
                    {detail && (
                      <>
                        {detail.args !== null && detail.args !== undefined && (
                          <div>
                            <div className="mb-1 font-medium text-control">调用入参（{item.name}）</div>
                            <pre className="m-0 max-h-36 overflow-auto rounded border border-line bg-white p-2 text-[11px]">
                              {formatBlock(detail.args)}
                            </pre>
                          </div>
                        )}
                        <div>
                          <div className="mb-1 font-medium text-control">返回输出</div>
                          <pre className="m-0 max-h-40 overflow-auto rounded border border-line bg-white p-2 text-[11px]">
                            {formatBlock(detail.output)}
                          </pre>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ReasoningBlock({
  round,
  totalRounds,
  text,
  charCount,
}: {
  round: number;
  totalRounds: number;
  text: string;
  charCount: number;
}) {
  const [open, setOpen] = useState(charCount <= 360);
  const label = totalRounds > 1 ? `思考过程 · 第 ${round} 轮（${charCount} 字）` : `思考过程（${charCount} 字）`;
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 -ml-1.5 text-xs text-muted hover:bg-canvas hover:text-ink"
      >
        <span>{label}</span>
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
      {open && (
        <div className="scrollbar-subtle mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-canvas px-3 py-2 text-xs leading-relaxed text-control [overflow-wrap:anywhere]">
          {text}
        </div>
      )}
    </div>
  );
}

/** 已完成助手回复上方的轻折叠思考与工具时间线；默认收起、首屏零请求，展开按需加载。 */
export function RunProcessTrace({ runId, run }: { runId: string; run?: Run }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<RunProcessPayload | null>(null);

  if (run && run.details_available === false) return null;

  const toolCalls = data?.tool_count ?? run?.tool_calls ?? 0;
  const activeMs = run?.active_ms ?? 0;
  const summaryParts: string[] = [];
  if (activeMs > 0) summaryParts.push(`用时 ${formatCompactDuration(activeMs)}`);
  if (toolCalls > 0) summaryParts.push(`${toolCalls} 步工具`);
  const triggerText = summaryParts.length > 0 ? summaryParts.join(' · ') : '查看思考与执行过程';

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (!next || data || loading) return;
    setLoading(true);
    setError('');
    try {
      const payload = await api<RunProcessPayload>(`/api/runs/${encodeURIComponent(runId)}/process`);
      setData(payload);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setLoading(false);
    }
  }

  const totalReasoningRounds =
    data?.segments.filter((segment) => segment.kind === 'reasoning').length ?? 0;

  return (
    <div className="run-process-trace mb-2.5 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => void toggle()}
        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 -ml-2 text-xs text-muted hover:bg-canvas hover:text-ink"
      >
        <span>{triggerText}</span>
        {open ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        )}
      </button>
      {open && (
        <div
          role="region"
          aria-label="思考与执行过程"
          className="mt-1.5 ml-1 space-y-2 border-l-2 border-line pl-3.5 text-xs"
        >
          {loading && <p className="m-0 text-muted">正在加载思考与执行轨迹…</p>}
          {error && (
            <div className="flex flex-wrap items-center gap-2 text-danger">
              <span>{error}</span>
              <button
                type="button"
                className="cursor-pointer underline"
                onClick={() => {
                  setData(null);
                  setError('');
                  void toggle();
                }}
              >
                重试
              </button>
            </div>
          )}
          {data && !data.details_available && (
            <p className="m-0 text-muted">完整思考与执行详情已过期。</p>
          )}
          {data && data.details_available && data.segments.length === 0 && (
            <p className="m-0 text-muted">本次回复未记录思考或工具步骤。</p>
          )}
          {data &&
            data.details_available &&
            data.segments.map((segment, index) =>
              segment.kind === 'reasoning' ? (
                <ReasoningBlock
                  key={`reasoning-${segment.round}-${index}`}
                  round={segment.round}
                  totalRounds={totalReasoningRounds}
                  text={segment.text}
                  charCount={segment.char_count}
                />
              ) : (
                <ToolGroupDisclosure
                  key={`tools-${index}-${segment.items[0]?.id ?? index}`}
                  runId={runId}
                  items={segment.items}
                />
              ),
            )}
          {data?.truncated && (
            <p className="m-0 text-[11px] text-muted">
              思考或步骤内容较长已按上限截断，完整记录可在任务详情中查看。
            </p>
          )}
          <div className="pt-0.5">
            <Link to={`/runs/${runId}`} className="text-[11px] text-brand hover:underline">
              查看完整任务详情 →
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
