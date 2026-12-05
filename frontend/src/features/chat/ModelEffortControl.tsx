import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, RotateCcw, Zap } from 'lucide-react';

export type ReasoningCapabilities = {
  levels: string[];
  default_level: string | null;
  can_disable: boolean;
  note: string;
};

const reasoningLabels: Record<string, string> = {
  off: '关闭',
  none: '无',
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
};

const reasoningShortLabels: Record<string, string> = {
  off: '关',
  none: '无',
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
};

const BRAND_TOKENS: Record<string, string> = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  gpt: 'GPT',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  llama: 'Llama',
  mistral: 'Mistral',
  glm: 'GLM',
  kimi: 'Kimi',
  mini: 'Mini',
  flash: 'Flash',
  chat: 'Chat',
  pro: 'Pro',
  max: 'Max',
  plus: 'Plus',
  lite: 'Lite',
  turbo: 'Turbo',
  reasoner: 'Reasoner',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  coder: 'Coder',
};

/** 将模型原始 ID（如 deepseek-flash）格式化为美观显示名（DeepSeek Flash），不改变底层传参。 */
export function formatModelDisplayName(raw?: string | null): string {
  if (!raw || !raw.trim()) return '读取模型…';
  const trimmed = raw.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  const core = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (BRAND_TOKENS[lower]) return BRAND_TOKENS[lower];
      if (/^[a-z]/.test(part)) return part[0].toUpperCase() + part.slice(1);
      return part;
    })
    .join(' ');
}

type Stop = {
  value: string;
  label: string;
  short: string;
};

function buildStops(capabilities?: ReasoningCapabilities | null): Stop[] {
  if (!capabilities?.levels?.length) return [];
  const stops: Stop[] = [];
  if (capabilities.can_disable && !capabilities.levels.includes('off')) {
    stops.push({ value: 'off', label: '关闭', short: '关' });
  }
  for (const level of capabilities.levels) {
    stops.push({
      value: level,
      label: reasoningLabels[level] ?? level,
      short: reasoningShortLabels[level] ?? level,
    });
  }
  return stops;
}

export function ModelEffortControl({
  model,
  modelEnabled,
  reasoning,
  capabilities,
  disabled,
  onChangeReasoning,
}: {
  model?: string;
  modelEnabled?: boolean;
  reasoning: string;
  capabilities?: ReasoningCapabilities | null;
  disabled?: boolean;
  onChangeReasoning: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pickingModel, setPickingModel] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  const stops = buildStops(capabilities);
  const hasLevels = stops.length > 0;
  const displayName = formatModelDisplayName(model);

  const effectiveLevel =
    reasoning === 'default'
      ? (capabilities?.default_level ?? stops[Math.floor(stops.length / 2)]?.value ?? 'default')
      : reasoning;
  const activeIdx = hasLevels
    ? Math.max(
        0,
        stops.findIndex((item) => item.value === effectiveLevel),
      )
    : -1;
  const activeStop = activeIdx >= 0 ? stops[activeIdx] : null;
  const effortShort = hasLevels
    ? reasoning === 'default'
      ? capabilities?.default_level
        ? `默认·${reasoningLabels[capabilities.default_level] ?? capabilities.default_level}`
        : '默认'
      : (activeStop?.label ?? reasoningLabels[reasoning] ?? reasoning)
    : null;

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) {
        setOpen(false);
        setPickingModel(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setPickingModel(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const fillPercent =
    stops.length <= 1 ? 100 : Math.round(((activeIdx + 0.5) / stops.length) * 100);

  return (
    <div ref={box} className="composer-popover-anchor relative shrink-0">
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-label={hasLevels ? '模型与思考强度' : '当前模型'}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={`${model ?? '正在读取模型'} · ${
          modelEnabled === undefined
            ? '正在读取状态'
            : modelEnabled
              ? '模型调用已开启'
              : '模型调用关闭'
        }`}
        onClick={() => {
          setPickingModel(false);
          setOpen((prev) => !prev);
        }}
        className={`inline-flex h-8 max-w-[230px] cursor-pointer items-center gap-1.5 rounded-full border border-line px-2.5 text-xs transition-colors disabled:opacity-50 max-md:max-w-[155px] max-md:px-2 max-md:text-[11px] ${
          open ? 'bg-[#f3f4f6] text-ink' : 'bg-transparent text-control hover:bg-[#f3f4f6] hover:text-ink'
        }`}
      >
        <span className={'truncate font-medium text-ink ' + (effortShort ? 'max-[480px]:hidden' : 'max-[480px]:max-w-[70px]')}>{displayName}</span>
        {effortShort && (
          <>
            <span className="text-[#cbd5e1] max-[480px]:hidden" aria-hidden="true">
              ·
            </span>
            <span className="max-[480px]:hidden shrink-0 font-medium text-brand">{effortShort}</span>
            <span className="min-[481px]:hidden min-w-0 truncate font-medium text-brand">思考·{activeStop?.short ?? effortShort}</span>
          </>
        )}
        <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden="true" />
      </button>

      {open && (
        <div
          id={popoverId}
          role="region"
          aria-label="模型与思考强度设置"
          className="composer-popover absolute right-0 bottom-[calc(100%+10px)] z-30 w-[min(256px,calc(100vw-32px))] rounded-2xl border border-[#e8eaed] bg-white p-3.5 shadow-[0_12px_34px_rgba(15,23,42,0.11)]"
        >
          {pickingModel || !hasLevels ? (
            <div>
              <div className="mb-2.5 flex items-center justify-between">
                {hasLevels ? (
                  <button
                    type="button"
                    aria-label="返回思考强度调节"
                    onClick={() => setPickingModel(false)}
                    className="grid size-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-[#f3f4f6] hover:text-ink"
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                  </button>
                ) : (
                  <span className="size-6" />
                )}
                <span className="text-xs font-semibold text-ink">选择模型</span>
                <span className="size-6" />
              </div>
              <div className="grid gap-1">
                <button
                  type="button"
                  aria-pressed="true"
                  onClick={() => {
                    if (hasLevels) setPickingModel(false);
                    else setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border-0 bg-[#eef5f2] px-2.5 py-2 text-left text-xs text-brand"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold">{displayName}</div>
                    <div className="truncate text-[11px] font-normal text-muted">
                      {model ?? '当前配置模型'} ·{' '}
                      {modelEnabled === false ? '离线模式' : '已就绪'}
                    </div>
                  </div>
                  <Check size={14} className="shrink-0" aria-hidden="true" />
                </button>
              </div>
              {!hasLevels && (
                <p className="mt-2.5 mb-0 rounded-lg bg-canvas px-2.5 py-2 text-[11px] leading-relaxed text-muted">
                  {capabilities?.note || '思考强度由当前模型供应商默认控制。'}
                </p>
              )}
            </div>
          ) : (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <span
                  className="grid size-6 place-items-center text-muted"
                  title={capabilities?.note || '调节本会话思考强度'}
                >
                  <Zap size={14} aria-hidden="true" />
                </span>
                <div className="text-center text-sm font-semibold text-brand">
                  {activeStop?.label ?? effortShort}
                  {reasoning === 'default' && (
                    <span className="ml-1 text-[11px] font-normal text-muted">默认</span>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="恢复默认思考强度"
                  title="恢复默认思考强度"
                  disabled={disabled || reasoning === 'default'}
                  onClick={() => onChangeReasoning('default')}
                  className="grid size-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-[#f3f4f6] hover:text-ink disabled:cursor-default disabled:opacity-35"
                >
                  <RotateCcw size={13} aria-hidden="true" />
                </button>
              </div>

              <button
                type="button"
                onClick={() => setPickingModel(true)}
                className="mx-auto mb-3 flex w-full cursor-pointer items-center justify-center gap-1 rounded-full border-0 bg-transparent px-2.5 py-1 text-xs text-control hover:bg-[#f3f4f6] hover:text-ink"
              >
                <span className="truncate font-medium">{displayName}</span>
                <ChevronRight size={13} className="shrink-0 text-muted" aria-hidden="true" />
              </button>

              <div
                role="radiogroup"
                aria-label="思考强度"
                className="relative flex h-[30px] items-center justify-between rounded-full bg-[#eaedf0] p-[3px]"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-brand transition-[width] duration-150"
                  style={{ width: `${Math.min(100, Math.max(16, fillPercent))}%` }}
                />
                {stops.map((stop, idx) => {
                  const isCurrent = idx === activeIdx;
                  const isPassed = idx < activeIdx;
                  return (
                    <button
                      key={stop.value}
                      type="button"
                      role="radio"
                      aria-checked={isCurrent}
                      aria-label={`思考强度：${stop.label}`}
                      disabled={disabled}
                      onClick={() => onChangeReasoning(stop.value)}
                      className={`relative z-[2] grid size-6 cursor-pointer place-items-center rounded-full border-0 p-0 transition-all ${
                        isCurrent
                          ? 'bg-white shadow-[0_1px_4px_rgba(15,23,42,0.22)]'
                          : 'bg-transparent'
                      }`}
                    >
                      {!isCurrent && (
                        <span
                          aria-hidden="true"
                          className={`size-1 rounded-full ${
                            isPassed ? 'bg-white/65' : 'bg-[#6b7280]/55'
                          }`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              <div
                className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-muted"
                aria-hidden="true"
              >
                {stops.map((stop, idx) => (
                  <span
                    key={stop.value}
                    className={idx === activeIdx ? 'font-semibold text-brand' : undefined}
                  >
                    {stop.short}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
