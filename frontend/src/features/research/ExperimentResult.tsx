import type { Attempt } from './experimentApi';
const faults: Record<string, string> = {
  retrieval_or_context_selection: '正确片段未进上下文', answer_misuse: '已有证据被误用', none_observed: '未发现这两类问题',
};

export function ResearchExperimentResult({ result, status }: Pick<Attempt, 'result' | 'status'>) {
  if (!result) return null;
  return <div className="grid min-w-0 gap-3">
    {status === 'stale' && <p className="m-0 text-xs font-medium text-control">历史回执，仅供核对</p>}
    <div className="rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-4 py-3 text-sm text-[#1e463a]">
      <strong className="mb-1 block text-xs text-brand">实验结论与局限</strong>
      <p className="m-0 font-medium">{result.conclusion}</p>
      {result.limitation && <p className="mt-1.5 mb-0 text-xs text-control">{result.limitation}</p>}
    </div>
    {result.cases.length > 0 && <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-left text-xs">
        <thead><tr className="border-b border-line bg-canvas text-muted">
          <th className="px-3 py-2 font-semibold">样本</th>
          <th className="px-3 py-2 font-semibold">故障归因</th>
          <th className="px-3 py-2 font-semibold">上下文命中</th>
          <th className="px-3 py-2 font-semibold">原回答</th>
        </tr></thead>
        <tbody className="divide-y divide-line">
          {result.cases.map((row) => <tr key={row.id}>
            <td className="px-3 py-2 font-mono font-medium text-ink">{row.id}</td>
            <td className="px-3 py-2 text-control">{faults[row.fault] ?? row.fault}</td>
            <td className="px-3 py-2 text-control">
              {row.observed_context_has_gold ? '是' : '否'} →{' '}
              <strong className={row.reranked_context_has_gold ? 'text-brand' : 'text-control'}>
                {row.reranked_context_has_gold ? '是' : '否'}
              </strong>
            </td>
            <td className="px-3 py-2 text-control">{row.observed_answer_correct ? '正确' : '有误'}</td>
          </tr>)}
        </tbody>
      </table>
    </div>}
  </div>;
}
