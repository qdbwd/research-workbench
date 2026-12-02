import { Link, useLocation } from 'react-router-dom';
import { Pencil, Sparkles } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { returnLinkState } from '../../shared/ui/Workbench';
import type { ResearchRevision } from './api';

export const briefFields = [
  { name: 'goal', label: '研发目标', max: 2000 },
  { name: 'scope', label: '研究范围', max: 4000 },
  { name: 'constraints', label: '约束条件', max: 4000 },
  { name: 'acceptance_criteria', label: '验收标准', max: 4000 },
  { name: 'key_decisions', label: '关键决策', max: 4000 },
  { name: 'blockers', label: '当前阻塞', max: 4000 },
  { name: 'next_action', label: '下一步', max: 4000 },
] as const;

export type Brief = Record<(typeof briefFields)[number]['name'], string>;

const emptyHints: Record<Exclude<(typeof briefFields)[number]['name'], 'goal'>, string> = {
  scope: '待补充（首轮推进时助手会自动归纳）',
  constraints: '待补充（例如时间窗口、兼容性或成本边界）',
  acceptance_criteria: '待补充（例如结论需锚定固定版本证据）',
  key_decisions: '研究推进中逐步沉淀',
  blockers: '暂无阻塞',
  next_action: '点击「自主推进」或让助手草拟简报开始调研',
};

export const sampleBrief: Brief = {
  goal: '比较内部文档检索方案',
  scope: '用现有技术文档和人工标注问题核对召回结果。',
  constraints: '沿用现有 PostgreSQL，离线运行评测。',
  acceptance_criteria: '比较现有关键词检索与候选方案，记录每条漏检的原因。',
  key_decisions: '先建立可复现的关键词检索基线。',
  blockers: '',
  next_action: '整理包含缩写、别名和跨段引用的十个查询。',
};

export function ResearchBrief({
  brief,
  title = '研发简报',
  materials,
  onEdit,
  onAutoDraft,
  autoDraftBusy = false,
  autoDraftNotice,
  autoDraftChat,
}: {
  brief: Brief;
  title?: string;
  materials?: ResearchRevision['state']['material_refs'];
  onEdit?: () => void;
  onAutoDraft?: () => void;
  autoDraftBusy?: boolean;
  autoDraftNotice?: string;
  autoDraftChat?: string | null;
}) {
  const location = useLocation();
  const returnToWorkbench = returnLinkState(location, '返回研发工作台');
  const detailFields = briefFields.slice(1) as readonly {
    name: Exclude<(typeof briefFields)[number]['name'], 'goal'>;
    label: string;
    max: number;
  }[];
  const hasBlankFields = detailFields.some(({ name }) => !brief[name]?.trim());

  return (
    <section className="min-w-0 rounded-2xl border border-line bg-white p-5 md:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
        <h2 className="m-0 text-base font-semibold text-ink">{title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          {onAutoDraft && hasBlankFields && (
            <Button
              type="button"
              className="button-secondary text-xs text-brand"
              disabled={autoDraftBusy}
              onClick={onAutoDraft}
            >
              <Sparkles size={13} aria-hidden="true" />
              {autoDraftBusy ? '助手正在补全…' : '让助手补全空白项'}
            </Button>
          )}
          {onEdit && (
            <Button type="button" className="button-secondary rounded-full text-xs" onClick={onEdit}>
              <Pencil size={13} aria-hidden="true" /> 编辑简报
            </Button>
          )}
        </div>
      </div>

      <div className="mb-4">
        <div className="mb-1.5 text-xs font-semibold text-muted">研发目标</div>
        <div className="rounded-xl border border-[#eef0f2] bg-canvas px-4 py-3.5 text-sm leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
          {brief.goal || <span className="text-muted">未填写</span>}
        </div>
      </div>

      {autoDraftNotice && (
        <p
          role="status"
          className="mb-4 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-2.5 text-xs text-brand"
        >
          {autoDraftNotice}
        </p>
      )}

      {autoDraftBusy && <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-3 text-xs text-brand">
        <div role="progressbar" aria-label="助手正在补全空白项" className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-brand motion-reduce:animate-none" />
          助手正在读取已有材料并补全空白项…
        </div>
        {autoDraftChat && <Link className="button button-secondary button-compact text-xs" to={autoDraftChat}>查看对话实时过程 ↗</Link>}
      </div>}

      <dl className="m-0 grid min-w-0 gap-3 md:grid-cols-2">
        {detailFields.map(({ name, label }) => {
          const val = brief[name]?.trim();
          return (
            <div
              key={name}
              className={`min-w-0 rounded-xl border px-3.5 py-3 ${
                val
                  ? 'border-[#eef0f2] bg-white'
                  : 'border-dashed border-line bg-[#fcfcfd]'
              }`}
            >
              <dt className="text-xs font-semibold text-muted">{label}</dt>
              <dd
                className={`mt-1.5 mb-0 ml-0 text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] ${
                  val ? 'text-ink' : 'text-xs text-[#9ca3af]'
                }`}
              >
                {val || emptyHints[name]}
              </dd>
            </div>
          );
        })}
      </dl>

      {Boolean(materials?.length) && (
        <section className="mt-4 border-t border-line pt-4">
          <h3 className="m-0 text-xs font-semibold text-muted">
            启动时关联的材料（{materials?.length}）
          </h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {materials?.map((item) => (
              <Link
                key={item.source_version_id}
                to={`/sources/${encodeURIComponent(item.source_id)}?version=${encodeURIComponent(item.source_version_id)}`}
                state={returnToWorkbench}
                className="inline-flex items-center rounded-full border border-line bg-canvas px-3 py-1 text-xs font-medium text-brand hover:border-[#cde0d8] hover:bg-[#eef5f2] hover:no-underline"
              >
                {item.title}
              </Link>
            ))}
          </div>
        </section>
      )}
    </section>
  );
}
