import { CircleAlert } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { send, usePagedResource, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { useApplicationActivity, type ManagementNotice } from '../activity/ApplicationActivity';

const labels = {
  conversation: '会话', knowledge: '知识文章', run: '运行记录',
  source: '材料', delivery: '已交付文件', draft: '草稿',
};
type Detail = Pick<ManagementNotice, 'id' | 'status' | 'target_kind'> & { summary?: { title?: string } };
const failed = (item: ManagementNotice) => item.kind === 'deletion' && item.status === 'failed';
const matches = (item: ManagementNotice, id: string) => item.id === id || item.target_id === id;

export function FailedDeletionsCard() {
  const [params, setParams] = useSearchParams();
  const { data, mounted, error } = useApplicationActivity();
  const selected = params.get('deletion') || '';
  const summary = data?.management.items.filter(failed) ?? [];
  // 等共享摘要就绪再判断是否需要补查直链，避免进入系统页就重复请求。
  if (!summary.length && (!selected || (mounted && !data && !error))) return null;
  const lookup = selected && !summary.some(row => matches(row, selected)) ? selected : '';
  function clearSelection() {
    const next = new URLSearchParams(params);
    next.delete('deletion');
    setParams(next, { replace: true });
  }
  return <FailureList key={selected} summary={summary} selected={selected}
    lookup={lookup} clearSelection={clearSelection} />;
}

function FailureList({ summary, selected, lookup, clearSelection }: {
  summary: ManagementNotice[]; selected: string; lookup: string; clearSelection: () => void;
}) {
  const activity = useApplicationActivity();
  const workspace = useWorkspace();
  const [expanded, expand] = useState(false);
  const [tick, refresh] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const truncated = activity.data?.management.truncated;
  const paging = Boolean(lookup || (truncated && expanded));
  const page = usePagedResource<ManagementNotice>(paging ? '/api/activity/management?kind=deletion' : null, tick);
  const rows = new Map(summary.map(item => [item.id, item]));
  for (const item of page.data.filter(failed)) rows.set(item.id, item);

  // 直链可能标识资产作业或会话本身。只有资产不存在时才按会话查，禁止根据写请求试探类型。
  const detailId = lookup && !(page.loading && page.data.length === 0) && !page.error && !page.data.some(row => matches(row, lookup))
    ? encodeURIComponent(lookup) : '';
  const asset = useResource<Detail>(detailId ? '/api/asset-deletions/' + detailId : null, tick);
  const chat = useResource<Detail>(detailId && asset.errorStatus === 404
    ? '/api/conversations/' + detailId + '/deletion' : null, tick);
  const detail = chat.data ?? asset.data;
  if (detail?.status === 'failed') {
    rows.set(detail.id, {
      id: detail.id, kind: 'deletion', status: 'failed', attention: true,
      target_kind: chat.data ? 'conversation' : detail.target_kind,
      target_id: chat.data ? lookup : null, href: '/system',
      label: '后台删除未完成：' + (detail.summary?.title || '已移除的内容'),
    });
  }
  const loading = page.loading || asset.loading || chat.loading;
  const readError = page.error || (asset.errorStatus !== 404 && asset.error) || (chat.errorStatus !== 404 && chat.error);
  const items = [...rows.values()].sort((a, b) => Number(matches(b, selected)) - Number(matches(a, selected)));
  const missing = selected && !items.some(item => matches(item, selected));

  async function retry(item: ManagementNotice) {
    if (busy) return;
    setBusy(item.id);
    setError('');
    const path = item.target_kind === 'conversation' || item.target_id
      ? '/api/conversations/' + encodeURIComponent(item.target_id ?? item.id) + '/deletion/retry'
      : '/api/asset-deletions/' + encodeURIComponent(item.id) + '/retry';
    try {
      await send(path);
      if (selected && matches(item, selected)) clearSelection();
      else refresh(value => value + 1);
      activity.refresh();
      workspace.refresh();
    } catch {
      setError('重试清理失败，请检查后台执行器状态后再试。');
    } finally {
      setBusy('');
    }
  }

  return <section aria-label="后台清理异常" className="overflow-hidden rounded-xl border border-[#f5c2c0] bg-white">
    <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#f5c2c0] bg-[#fef2f2] px-[18px] py-3">
      <h2 className="m-0 inline-flex items-center gap-2 text-[13.5px] font-semibold text-[#a03e36]">
        <CircleAlert size={15} aria-hidden="true" />
        后台清理异常{items.length > 0 && `（${items.length} 项需手动重试）`}
      </h2>
      <div className="flex flex-wrap gap-2">
        {selected && <Button variant="secondary" compact disabled={!!busy} onClick={clearSelection}>清除选择</Button>}
        <Button variant="secondary" compact disabled={!!busy || loading} onClick={() => {
          setError(''); activity.refresh(); refresh(value => value + 1);
        }}>刷新进度</Button>
      </div>
    </div>
    {(error || readError || activity.error) && <div className="mx-[18px] mt-3">
      <ErrorBox message={error || '暂时无法核对清理状态，请刷新进度后再试。'} />
    </div>}
    {missing && !loading && !readError && <p role="status" className="mx-[18px] my-3 text-xs text-muted">
      {detail?.status === 'completed' ? '清理已完成，仍有依赖的内容已保留。' : '所选清理当前无需重试。'}
    </p>}
    {items.map(item => <div key={item.id} aria-label={selected && matches(item, selected) ? '选中的删除记录' : undefined}
      className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-[18px] py-3 last:border-0">
      <div className="min-w-0 flex-[1_1_210px]">
        <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium [overflow-wrap:anywhere]">
          <StatusPill tone="danger">{item.target_kind ? labels[item.target_kind] ?? '后台项' : item.target_id ? '会话' : '后台项'}</StatusPill>
          <span>{item.label}</span>
        </div>
        <p className="mt-1 mb-0 text-xs text-muted">已从日常列表移除，后台清理未完成，可手动重试。</p>
      </div>
      <Button variant="secondary" compact disabled={!!busy} onClick={() => void retry(item)}>
        {busy === item.id ? '重试中…' : '重试清理'}
      </Button>
    </div>)}
    {loading && <Loading />}
    {truncated && !paging && <Button variant="secondary" compact className="mx-[18px] my-3"
      onClick={() => expand(true)}>查看全部未完成清理</Button>}
    {paging && page.next && <Button variant="secondary" compact className="mx-[18px] my-3"
      disabled={loading} onClick={() => void page.loadMore()}>加载更多</Button>}
  </section>;
}
