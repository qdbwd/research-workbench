import { Button } from '../../shared/ui/Button';
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { messageOf, send, terminal, useResource } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { ScrollPanel } from '../../shared/ui/ScrollPanel';

type Usage = {
  basis?: string;
  input_tokens: number | null;
  model_window: number;
  working_window: number;
  percentage: number | null;
  estimated: boolean;
  output_reserve: number;
  framing_reserve: number;
  summary_trigger_tokens: number;
  summary_trigger_basis?: string;
  unavailable_reason?: string;
  components?: {
    system_rules: number;
    required_background: number;
    optional_background: number;
    history: number;
    tool_schemas: number;
    protocol_base: number;
  } | null;
};

const COMPONENT_META = [
  { key: 'history', label: '工作对话', color: 'bg-[#2563eb]' },
  { key: 'tool_schemas', label: '工具定义', color: 'bg-[#0d9488]' },
  { key: 'system_rules', label: '系统规则', color: 'bg-[#ea580c]' },
  { key: 'required_background', label: '必需任务背景', color: 'bg-[#6366f1]' },
  { key: 'optional_background', label: '可补读背景', color: 'bg-[#8b5cf6]' },
  { key: 'protocol_base', label: '协议基础量', color: 'bg-[#9ca3af]' },
] as const;

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatPct(part: number, total: number): string {
  if (total <= 0) return '0.0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

/** 展示最近一次主模型输入占用与分段组成。只在运行或压缩期间轮询，切换会话由 useResource 取消旧请求。 */
export function ContextUsage({
  conversationId,
  active,
  version,
  onChanged,
}: {
  conversationId: string;
  active: boolean;
  version: number | string;
  onChanged?: () => void;
}) {
  const [tick, setTick] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showMeta, setShowMeta] = useState(false);
  const key = useRef('');
  const watched = useRef('');
  const [open, setOpen] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const control = useResource<{ available: boolean; reason: string; run: Run | null }>(
    `/api/conversations/${conversationId}/context-compaction`,
    `${version}:${tick}`,
  );
  const compacting = Boolean(control.data?.run && !terminal(control.data.run.status));
  const { data, error } = useResource<Usage>(
    `/api/conversations/${conversationId}/context-usage`,
    `${version}:${tick}`,
  );
  useEffect(() => {
    if (!active && !accepted && !compacting) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 2000);
    return () => window.clearInterval(timer);
  }, [active, accepted, compacting, conversationId]);
  useEffect(() => {
    const run = control.data?.run;
    if (run && terminal(run.status) && watched.current === run.id) {
      watched.current = '';
      const frame = requestAnimationFrame(() => {
        setAccepted(false);
        onChanged?.();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [control.data, onChanged]);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (!details.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const known = !error && typeof data?.percentage === 'number' && Number.isFinite(data.percentage);
  const pctDisplay = known ? `${data!.percentage}%` : '—';
  const usageLabel = `上下文 ${pctDisplay}`;
  // 圆环只把已测得的比例映射到弧长；无记录时保留空轨道，不伪装成已用 0%。
  const progress = known ? Math.max(0, Math.min(100, data!.percentage!)) : 0;
  const ringStroke =
    progress >= 85
      ? 'stroke-danger'
      : progress >= 70
        ? 'stroke-[#b7791f]'
        : 'stroke-brand';
  const pctTone =
    progress >= 85 ? 'text-danger' : progress >= 70 ? 'text-[#9a6700]' : 'text-control';

  const format = (value: number) => value.toLocaleString('en-US');
  const workingWindow = data?.working_window ?? 0;
  const inputTokens = data?.input_tokens ?? 0;
  const remainingTokens = known && workingWindow > 0 ? Math.max(0, workingWindow - inputTokens) : 0;
  const sourceTag = data?.estimated ? '本地估计' : '供应商用量';
  const basisLabel =
    data?.basis === 'manual_compaction_estimate'
      ? '主动压缩后工作上下文'
      : data?.basis === 'after_turn_compaction_estimate'
        ? '轮末压缩后工作上下文'
        : '最近一次模型输入';

  const rows = data?.components
    ? COMPONENT_META.map((item) => ({
        ...item,
        tokens: data.components![item.key] ?? 0,
      }))
    : [];
  const barDenominator =
    workingWindow > 0
      ? workingWindow
      : rows.reduce((sum, item) => sum + item.tokens, 0) || 1;

  return (
    <div
      className="context-usage static m-0 max-w-full shrink-0 text-xs"
      ref={details}
    >
      <Button ref={trigger} type="button" variant={open ? 'brand' : 'secondary'} compact pill
        className="h-[34px] max-md:h-8 max-md:px-2"
        aria-label={usageLabel}
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        title={`${usageLabel} · 点击查看上下文组成与压缩`}
      >
        <svg
          className={`context-ring size-4 shrink-0 fill-none stroke-[2.4] ${known ? '' : 'is-unknown opacity-65'}`}
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <circle className="context-ring-track stroke-[#e5e7eb]" cx="10" cy="10" r="7" />
          {known && (
            <circle
              className={`context-ring-value ${ringStroke}`}
              cx="10"
              cy="10"
              r="7"
              pathLength="100"
              strokeDasharray={`${progress} 100`}
              transform="rotate(-90 10 10)"
            />
          )}
        </svg>
        <span className={`tabular-nums text-xs font-medium ${pctTone}`}>{pctDisplay}</span>
        <span className="sr-only">{usageLabel}</span>
      </Button>

      {open && <div id={panelId} className="context-usage-details scrollbar-subtle absolute right-3.5 bottom-[58px] z-20 max-h-[65dvh] w-[min(324px,calc(100%_-_24px))] overflow-y-auto rounded-xl border border-line bg-white p-4 whitespace-normal shadow-[0_12px_32px_rgba(15,23,42,0.12)]">
        {/* 顶栏：标题 + 总占用率 + 精确 token 配额 */}
        <div className="mb-2.5">
          <div className="text-[11px] font-medium text-muted">上下文窗口</div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <strong className="context-usage-heading text-sm font-semibold text-ink tabular-nums">
              {known ? `已使用 ${data!.percentage}%` : '暂无上下文占用'}
            </strong>
            {known && (
              <span
                className="text-xs text-muted tabular-nums"
                title={`${format(inputTokens)} / ${format(workingWindow)} tokens（${sourceTag}）`}
              >
                {formatCompactTokens(inputTokens)} / {formatCompactTokens(workingWindow)}
              </span>
            )}
          </div>
        </div>

        {/* 分段彩色进度条 */}
        {known && (
          <div
            className="mb-3.5 flex h-2 w-full overflow-hidden rounded-full bg-[#f3f4f6]"
            aria-hidden="true"
          >
            {rows.length > 0 ? (
              rows.map((item) => {
                if (item.tokens <= 0) return null;
                const widthPct = Math.min(100, (item.tokens / barDenominator) * 100);
                return (
                  <span
                    key={item.key}
                    className={`${item.color} h-full first:rounded-l-full last:rounded-r-full`}
                    style={{ width: `${Math.max(widthPct, 0.6)}%` }}
                  />
                );
              })
            ) : (
              <span className="h-full rounded-full bg-brand" style={{ width: `${progress}%` }} />
            )}
          </div>
        )}

        {/* 不可用/空态说明 */}
        {!known && (
          <p className="mb-3 text-xs leading-relaxed text-muted">
            {error
              ? `暂时无法读取：${error}`
              : data?.unavailable_reason === 'legacy_byte_estimate'
                ? '旧记录仅有字节估算，无法显示可靠的 token 百分比。'
                : data?.unavailable_reason === 'full_prompt_unavailable'
                  ? '已压缩工作历史；完整占用将在下次模型调用后更新。'
                  : '尚无模型输入记录，发送消息后自动更新。'}
          </p>
        )}

        {/* 组成明细列表（对齐图二：色点 + 类别 + 紧凑 token + 占比） */}
        {known && rows.length > 0 && (
          <ScrollPanel title="上下文组成" height="max-h-[170px]">
          <dl className="m-0 space-y-1.5 px-3 py-2 text-xs">
            {rows.map((item) => (
              <div key={item.key} className="flex items-center justify-between gap-2">
                <dt className="flex min-w-0 items-center gap-2 text-ink">
                  <span className={`size-2.5 shrink-0 rounded-[3px] ${item.color}`} aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </dt>
                <dd className="m-0 flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-muted" title={`${format(item.tokens)} tokens`}>
                    {formatCompactTokens(item.tokens)}
                  </span>
                  <span className="w-11 text-right font-medium text-ink">
                    {formatPct(item.tokens, workingWindow)}
                  </span>
                </dd>
              </div>
            ))}
            {workingWindow > 0 && (
              <div className="flex items-center justify-between gap-2 border-t border-line pt-1.5">
                <dt className="flex min-w-0 items-center gap-2 text-muted">
                  <span className="size-2.5 shrink-0 rounded-[3px] bg-[#e5e7eb]" aria-hidden="true" />
                  <span>剩余空间</span>
                </dt>
                <dd className="m-0 flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-muted" title={`${format(remainingTokens)} tokens`}>
                    {formatCompactTokens(remainingTokens)}
                  </span>
                  <span className="w-11 text-right font-medium text-muted">
                    {formatPct(remainingTokens, workingWindow)}
                  </span>
                </dd>
              </div>
            )}
          </dl>
          </ScrollPanel>
        )}

        {/* 可展开的详细口径说明（收起时保持卡片极致清爽） */}
        {(known || data?.model_window) && (
          <div className="mt-3 border-t border-line pt-2.5">
            <Button variant="secondary" compact
              type="button"
              aria-expanded={showMeta}
              onClick={() => setShowMeta((v) => !v)}
              className="text-[11px]"
            >
              {showMeta ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>
                {basisLabel}（{sourceTag}）· 窗口与压缩参数
              </span>
            </Button>
            {showMeta && (
              <div className="mt-2 space-y-1 rounded-lg bg-canvas p-2.5 text-[11px] leading-relaxed text-control">
                {known && (
                  <p className="m-0">
                    精确计数：{format(inputTokens)} / {format(workingWindow)} tokens（{sourceTag}）。
                  </p>
                )}
                {data?.model_window ? (
                  <p className="m-0">
                    工作窗口 {format(data.working_window)} / 模型容量 {format(data.model_window)} tokens；
                    {data.summary_trigger_basis === 'input_tokens' ? '输入上下文' : '总占用'}超过{' '}
                    {format(data.summary_trigger_tokens)} 触发自动压缩（预留输出 {format(data.output_reserve)} + 余量 {format(data.framing_reserve)}）。
                  </p>
                ) : null}
                <p className="m-0 text-muted">
                  各分项为本地估算，总量以实际请求计数为准；这不是会话累计 token 消费。
                </p>
              </div>
            )}
          </div>
        )}

        {/* 底部操作区：立即压缩上下文 */}
        <div className="context-compaction-action mt-3 border-t border-line pt-3">
          <Button
            type="button"
            className="secondary button-secondary small w-full text-xs"
            disabled={submitting || accepted || compacting || !control.data?.available}
            onClick={async () => {
              setSubmitting(true);
              setActionError('');
              key.current ||= crypto.randomUUID();
              try {
                const run = await send<Run>(
                  `/api/conversations/${conversationId}/context-compaction`,
                  { request_key: key.current },
                );
                watched.current = run.id;
                key.current = '';
                setAccepted(true);
                setTick((value) => value + 1);
                onChanged?.();
              } catch (failure) {
                setActionError(messageOf(failure));
              } finally {
                setSubmitting(false);
              }
            }}
          >
            {submitting || accepted || compacting ? '正在压缩…' : '立即压缩上下文'}
          </Button>
          <p className="mt-1.5 mb-0 text-[11px] text-muted">
            生成工作摘要并保留原聊天记录（消耗少量模型请求）。
          </p>
          {control.data?.reason && <p className="mt-1 mb-0 text-[11px] text-control">{control.data.reason}</p>}
          {control.data?.run && terminal(control.data.run.status) && (
            <p role="status" className="mt-1 mb-0 text-[11px] text-brand">
              {control.data.run.stop_reason || control.data.run.outcome.message}
            </p>
          )}
          {(actionError || control.error) && (
            <p role="alert" className="mt-1 mb-0 text-[11px] text-danger">
              {actionError || control.error}
            </p>
          )}
        </div>
      </div>}
    </div>
  );
}
