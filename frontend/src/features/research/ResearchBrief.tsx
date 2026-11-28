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
}: {
  brief: Brief;
  title?: string;
  materials?: ResearchRevision['state']['material_refs'];
  onEdit?: () => void;
  onAutoDraft?: () => void;
  autoDraftBusy?: boolean;
  autoDraftNotice?: string;
}) {
  const location = useLocation();
  const returnToWorkbench = returnLinkState(location, '返回研发工作台');
  const detailFields = briefFields.slice(1) as readonly {
    name: Exclude<(typeof briefFields)[number]['name'], 'goal'>;
    label: string;
    max: number;
  }[];
  const allDetailsEmpty = detailFields.every(({ name }) => !brief[name]?.trim());

  return (
    <section className="min-w-0 rounded-2xl border border-line bg-white p-5 md:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-base font-semibold text-ink">{title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          {onAutoDraft && allDetailsEmpty && (
            <Button
              type="button"
              className="button-secondary rounded-full text-xs"
              disabled={autoDraftBusy}
              onClick={onAutoDraft}
            >
              <Sparkles size={13} aria-hidden="true" />
              {autoDraftBusy ? '正在请求助手草拟…' : '让助手草拟简报'}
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
          className="mb-4 rounded-xl bg-[#eef5f2] px-3.5 py-2.5 text-xs text-brand"
        >
          {autoDraftNotice}
        </p>
      )}

      {allDetailsEmpty && onAutoDraft && !autoDraftNotice && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-3 text-xs text-[#1e463a]">
          <span>
            其余 6 项结构化字段尚未填写。开始自主推进时助手会自动补全，也可以现在让助手基于目标与关联资料生成初稿。
          </span>
          <Button
            type="button"
            className="rounded-full text-xs"
            disabled={autoDraftBusy}
            onClick={onAutoDraft}
          >
            {autoDraftBusy ? '提交中…' : '立即草拟'}
          </Button>
        </div>
      )}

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
