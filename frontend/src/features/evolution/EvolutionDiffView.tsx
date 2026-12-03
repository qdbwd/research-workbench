import { slotLabels } from './SlotCapacityBar';

type Values = Record<string, string | number>;
export type EvolutionDiff = {
  before?: Values;
  after?: Values;
  reason?: string;
  reason_code?: string;
  rollback_revision?: number;
  unified_diff?: string;
};
const fields = [
  ['content', '正文'],
  ['memory_slot', '槽位'],
  ['scope', '作用域'],
  ['topic', '主题'],
  ['category', '类别'],
  ['status', '状态'],
];
const categoryLabels: Record<string, string> = {
  preference: '表达偏好',
  background: '用户背景',
  behavior: '协作习惯',
  cognitive: '思考与学习习惯',
  goal: '持续目标',
  correction: '明确纠正',
};

function displayValue(key: string, value: string | number | undefined) {
  if (key === 'memory_slot' && (value === 'user' || value === 'system')) return slotLabels[value];
  if (key === 'scope') return value === 'global' ? '全局' : value === 'topic' ? '指定主题' : '—';
  if (key === 'category') return categoryLabels[String(value)] ?? (value || '—');
  if (key === 'status')
    return (
      ({ active: '已生效', inactive: '已停用', archived: '已归档' } as Record<string, string>)[
        String(value)
      ] ?? '—'
    );
  return value || '—';
}

function diffFields(diff: EvolutionDiff | null | undefined, compact: boolean) {
  const { before = {}, after = {} } = diff ?? {};
  return fields.filter(([key]) => key in after && (!compact || after[key] !== before[key]));
}

export function hasEvolutionDiff(diff: EvolutionDiff | null | undefined, compact: boolean) {
  return Boolean(diff?.unified_diff?.trim()) || diffFields(diff, compact).length > 0;
}

export function EvolutionDiffView({ diff, compact = false }: {
  diff?: EvolutionDiff | null;
  compact?: boolean;
}) {
  const { before = {}, after = {}, unified_diff } = diff ?? {};
  if (unified_diff?.trim()) {
    const lines = unified_diff.split('\n');
    const file = lines.find(line => line.startsWith('+++ '))?.slice(4).replace(/^b\//, '') ?? 'SKILL.md';
    const line = unified_diff.match(/^@@ .*? \+(\d+)/m)?.[1];
    const added = lines.filter(text => text.startsWith('+') && !text.startsWith('+++')).length;
    const removed = lines.filter(text => text.startsWith('-') && !text.startsWith('---')).length;
    return (
      <div className="overflow-hidden rounded-xl border border-line">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-3.5 py-1.5 font-mono text-xs text-control">
          <span>{file}{line && ' · 第 ' + line + ' 行附近'}</span>
          <span className="flex gap-2 font-semibold"><span className="text-[#185940]">+{added} 行</span>
            {removed > 0 && <span className="text-[#a03e36]">−{removed} 行</span>}</span>
        </div>
      <pre
        aria-label="技能正文差异"
        className="scrollbar-subtle m-0 max-h-80 max-w-full overflow-auto whitespace-pre-wrap bg-white p-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]"
      >
        {lines.map((line, index) => (
          <span
            key={index}
            className={`block rounded px-2 ${
              line.startsWith('+') && !line.startsWith('+++')
                ? 'bg-[#e3f1e8] text-[#185940]'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'bg-[#fbeae8] text-[#a03e36]'
                  : 'text-muted'
            }`}
          >
            {line || '\u00a0'}
          </span>
        ))}
      </pre>
      </div>
    );
  }
  const rows = diffFields(diff, compact);
  if (!rows.length) return null;
  if (compact) {
    return <div className="overflow-hidden rounded-lg border border-line font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
      {rows.map(([key, label]) => <div key={key} className="whitespace-pre-wrap [&+&]:border-t [&+&]:border-line">
        {key in before && <p className="m-0 border-b border-[#fecaca] bg-[#fef2f2] px-2.5 py-[5px] text-[#991b1b]">
          <span aria-hidden="true">− </span><span className="sr-only">修改前 </span>
          {key !== 'content' && <span className="font-medium">{label}：</span>}{displayValue(key, before[key])}
        </p>}
        <p className="m-0 bg-[#ecfdf5] px-2.5 py-[5px] text-[#065f46]">
          <span aria-hidden="true">+ </span><span className="sr-only">修改后 </span>
          {key !== 'content' && <span className="font-medium">{label}：</span>}{displayValue(key, after[key])}
        </p>
      </div>)}
    </div>;
  }
  return (
    <dl className="my-2 grid min-w-0 gap-2 text-sm">
      {rows.map(([key, label]) => (
          <div
            key={key}
            className="grid min-w-0 gap-2.5 md:grid-cols-2"
          >
            <dt className="col-span-full text-xs font-medium text-muted">{label}</dt>
            <dd className="m-0 whitespace-pre-wrap rounded-xl border border-line bg-canvas p-3 text-[12.5px] [overflow-wrap:anywhere]">
              修改前 {displayValue(key, before[key])}
            </dd>
            <dd className="m-0 whitespace-pre-wrap rounded-xl border border-[#cde0d8] bg-[#eef5f2]/70 p-3 text-[12.5px] [overflow-wrap:anywhere]">
              修改后 {displayValue(key, after[key])}
            </dd>
          </div>
        ))}
    </dl>
  );
}
