import { Link } from 'react-router-dom';
import type { AdoptionPreview, CommitAdoptionPreview } from './mapApi';

export function AdoptionDetails({ preview }: { preview: AdoptionPreview | CommitAdoptionPreview }) {
  const activeEvidence = preview.evidence.filter((row) => row.available && Boolean(row.url));
  return <>
    <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
      {([['当前结论', preview.before], ['将采纳的结论', preview.after]] as const).map(([label, node]) => (
        <section key={label} className="min-w-0 rounded-lg border border-line p-3">
          <h3 className="m-0 text-sm font-semibold">{label}</h3>
          <p className="my-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {node ? node.conclusion || '暂无结论' : '目标地图尚无此节点。'}
          </p>
          {node?.reason && <p className="m-0 text-sm text-control [overflow-wrap:anywhere]">{node.reason}</p>}
          {node?.ruled_out && <div className="mt-2 rounded-lg border border-[#eed7ab] bg-[#fef8ec] p-2 text-xs text-[#80551d]">
            <strong>已排除方向 / 踩坑记录</strong>
            <p className="mt-1 mb-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{node.ruled_out}</p>
          </div>}
        </section>
      ))}
    </div>
    {activeEvidence.length > 0 && <ul className="m-0 grid gap-1 text-sm">
      {activeEvidence.map(row => <li key={row.id}>
        <Link to={row.url!} target="_blank" rel="noreferrer">{row.title ?? '查看摘录'}</Link>
      </li>)}
    </ul>}
  </>;
}
