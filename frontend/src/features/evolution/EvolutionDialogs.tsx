import { Select } from '../../shared/ui/Select';
import { useRef, useState, type FormEvent } from 'react';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import type { MemorySlot, SlotUsage } from './SlotCapacityBar';

const defaults = {
  auto_review_enabled: true,
  memory_auto_write: true,
  skill_auto_write: true,
  user_slot_char_limit: 2400,
  system_slot_char_limit: 3600,
  review_turn_threshold: 6,
  skill_tool_threshold: 8,
  curator_stale_days: 30,
  daily_budget_requests: 20,
};
export type EvolutionSettings = typeof defaults & {
  revision: number;
  slots: Record<MemorySlot, SlotUsage>;
  daily_used: number;
  daily_remaining: number;
};
const switches = [
  [
    'auto_review_enabled',
    '自动后台复盘',
    '达到轮次或工具阈值后在后台低优先级提炼记忆与技能改进',
  ],
  [
    'memory_auto_write',
    '记忆默认自动写入',
    '通过安全校验的普通记忆直接生效，锁定或超容仍需人工审核',
  ],
  [
    'skill_auto_write',
    '技能默认自动发布',
    '未锁定技能的补丁自动生成新版本，随时支持一键回滚',
  ],
] as const;
const limits = [
  ['user_slot_char_limit', '用户画像容量上限', 'user 槽注入对话的总字数', '字', 200, 20000],
  ['system_slot_char_limit', '环境与系统知识上限', 'system 槽注入对话的总字数', '字', 200, 30000],
  ['review_turn_threshold', '记忆复盘触发阈值', '单会话累计对话轮次', '轮', 1, 100],
  ['skill_tool_threshold', '技能复盘触发阈值', '单会话累计工具调用次数', '次', 1, 100],
  ['curator_stale_days', '整理过时判定周期', '超过该天数未用提醒复核', '天', 7, 365],
  ['daily_budget_requests', '每日复盘入队上限', 'UTC 当日自动+手动总次数', '次/日', 0, 500],
] as const;

export function EvolutionSettingsDialog({
  data,
  onClose,
  onSaved,
  onReload,
}: {
  data: EvolutionSettings;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const [draft, setDraft] = useState(() => ({
    ...defaults,
    ...Object.fromEntries(
      Object.keys(defaults).flatMap((key) => {
        const value = data[key as keyof typeof defaults];
        return value === undefined ? [] : [[key, value]];
      }),
    ),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await send(
        '/api/evolution/settings',
        { expected_revision: data.revision, ...draft },
        'PATCH',
      );
      onSaved();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="自进化设置"
      subtitle="控制后台复盘自动化程度、记忆容量与每日频次上限"
      size="medium"
      busy={busy}
      neutralBackdrop
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" compact className="min-h-8" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form="evolution-settings-form" compact className="min-h-8" disabled={busy}>
            保存自进化设置
          </Button>
        </>
      }
    >
      <form
        id="evolution-settings-form"
        onSubmit={(event) => void save(event)}
        className="grid gap-3.5"
      >
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-white">
          {switches.map(([key, label, hint]) => (
            <div key={key} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-ink">{label}</div>
                <div className="text-[11.5px] leading-snug text-muted">{hint}</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label={label}
                aria-checked={draft[key]}
                disabled={busy}
                onClick={() => setDraft({ ...draft, [key]: !draft[key] })}
                className="group relative h-[22px] w-10 shrink-0 cursor-pointer rounded-full border border-[#d1d5db] bg-[#e5e7eb] transition-colors aria-checked:border-brand aria-checked:bg-brand disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span
                  aria-hidden="true"
                  className="absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow-sm transition-transform group-aria-checked:translate-x-[18px]"
                />
              </button>
            </div>
          ))}
        </div>
        <div className="grid gap-2.5 md:grid-cols-2">
          {limits.map(([key, label, hint, unit, min, max]) => (
            <label
              key={key}
              className="m-0 grid min-w-0 gap-1 rounded-[10px] border border-line bg-canvas p-2.5"
            >
              <span className="text-xs font-semibold text-ink">{label}</span>
              <span className="text-[11px] font-normal text-muted">{hint}</span>
              <div className="mt-1 flex items-center overflow-hidden rounded-lg border border-line bg-white focus-within:border-brand">
                <input
                  type="number"
                  min={min}
                  max={max}
                  required
                  disabled={busy}
                  aria-label={label}
                  value={draft[key]}
                  onChange={(event) => setDraft({ ...draft, [key]: Number(event.target.value) })}
                  className="min-w-0 flex-1 border-0 bg-transparent px-2.5 py-1.5 text-[13px] font-medium text-ink shadow-none outline-none"
                />
                <span className="shrink-0 pr-2.5 text-xs font-normal text-muted">{unit}</span>
              </div>
            </label>
          ))}
        </div>
        <ErrorBox message={error} />
        {error && (
          <Button type="button" variant="secondary" compact className="justify-self-start" onClick={onReload}>
            重新载入设置
          </Button>
        )}
      </form>
    </Dialog>
  );
}

type ReviewType = 'memory_review' | 'skill_review' | 'combined_review';
export function ManualReviewDialog({
  initialType = 'memory_review',
  onClose,
  onQueued,
}: {
  initialType?: ReviewType;
  onClose: () => void;
  onQueued: () => void;
}) {
  const conversations = useResource<{ id: string; title: string }[]>(
    '/api/conversations?include_trials=false',
  );
  const [conversationId, setConversationId] = useState('');
  const [jobType, setJobType] = useState<ReviewType>(initialType);
  const [focus, setFocus] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<{ fingerprint: string; key: string } | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const fingerprint = JSON.stringify([conversationId, jobType, focus.trim()]);
    const key =
      request.current?.fingerprint === fingerprint ? request.current.key : crypto.randomUUID();
    request.current = { fingerprint, key };
    try {
      await send('/api/evolution/reviews', {
        conversation_id: conversationId,
        job_type: jobType,
        focus_hint: focus.trim(),
        request_key: key,
      });
      onQueued();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={initialType === 'skill_review' ? '立即复盘（技能）' : '立即复盘'}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" form="manual-review-form" disabled={busy || !conversationId}>
            发起复盘
          </Button>
        </>
      }
    >
      <form id="manual-review-form" className="grid gap-3" onSubmit={(event) => void submit(event)}>
        <label>
          复盘会话
          <Select
            aria-required="true"
            value={conversationId}
            disabled={busy}
            onValueChange={(nextValue) => setConversationId(nextValue)}
          >
            <Select.Option value="">选择会话</Select.Option>
            {conversations.data?.map(({ id, title }) => (
              <Select.Option key={id} value={id}>
                {title}
              </Select.Option>
            ))}
          </Select>
        </label>
        <label>
          复盘范围
          <Select
            value={jobType}
            disabled={busy}
            onValueChange={(nextValue) => setJobType(nextValue as ReviewType)}
          >
            <Select.Option value="memory_review">长期记忆</Select.Option>
            <Select.Option value="skill_review">技能</Select.Option>
            <Select.Option value="combined_review">长期记忆与技能</Select.Option>
          </Select>
        </label>
        <label>
          关注点（可选）
          <input
            value={focus}
            maxLength={500}
            disabled={busy}
            onChange={(e) => setFocus(e.target.value)}
          />
        </label>
        <ErrorBox message={error || conversations.error} />
      </form>
    </Dialog>
  );
}
