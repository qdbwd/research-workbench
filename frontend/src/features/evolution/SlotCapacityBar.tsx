export const slotLabels = { user: '用户画像', system: '环境与系统知识' };
export type MemorySlot = keyof typeof slotLabels;

export type SlotUsage = { character_count: number; entry_count: number; char_limit: number };

export function SlotCapacityBar({
  slot,
  usage,
  selected,
  onSelect,
}: {
  slot: MemorySlot;
  usage: SlotUsage;
  selected: boolean;
  onSelect: () => void;
}) {
  const { character_count: count, entry_count: entries, char_limit: limit } = usage;
  const percent = limit > 0 ? (count / limit) * 100 : 0;
  const value = Math.min(count, limit);
  const state = percent >= 100 ? '已达上限' : percent >= 85 ? '接近上限' : '';
  const color = percent >= 100 ? 'bg-danger' : percent >= 85 ? 'bg-[#c0a76b]' : 'bg-brand';
  return (
    <div className={`relative min-w-0 rounded-[10px] border px-3.5 py-[11px] transition-colors hover:border-[#cde0d8] ${selected ? 'border-brand bg-[#eef5f2]' : 'border-transparent bg-canvas'}`}>
      <div className="mb-[7px] flex flex-wrap items-center justify-between gap-1.5">
        <button type="button" aria-pressed={selected} onClick={onSelect}
          className="-ml-1.5 cursor-pointer rounded-md px-1.5 py-0.5 text-[13.5px] font-semibold text-brand after:absolute after:inset-0 after:rounded-[10px] aria-pressed:bg-[#d8ece2]">
          {slotLabels[slot]}（{slot}）
        </button>
        <span className="text-[11.5px] text-muted">{slot === 'user'
          ? '驱动对话习惯与读者画像'
          : '仅用于 Agent 工作经验，不注入读者画像'}</span>
      </div>
      <div
        role="progressbar"
        aria-label={`${slotLabels[slot]}容量`}
        aria-valuemin={0}
        aria-valuenow={value}
        aria-valuemax={limit}
        aria-valuetext={`${count} / ${limit} 字，${entries} 条${state ? '，' + state : ''}`}
        className="mb-1.5 h-[7px] overflow-hidden rounded-full bg-[#dfe5dd]"
      >
        <div
          className={`h-full rounded-full transition-[width] ${color}`}
          style={{ width: `${Math.min(percent, 100)}%` }}
        />
      </div>
      <p className="m-0 text-xs text-control">
        {count} / {limit} 字 · {entries} 条{state && ` · ${state}`}
      </p>
    </div>
  );
}
