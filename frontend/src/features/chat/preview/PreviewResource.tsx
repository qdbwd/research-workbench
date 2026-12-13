import { useState, type ReactNode } from 'react';
import { useResource } from '../../../shared/api/api';
import { Button } from '../../../shared/ui/Button';
import { ResourceUnavailable } from '../../../shared/ui/components';

export function PreviewFailure({ status, message, retry }: { status?: number; message: string; retry: () => void }) {
  return <div className="grid justify-items-start gap-2 rounded-xl border border-line bg-canvas p-4">
    <ResourceUnavailable status={status} message={message} />
    {status !== 404 && status !== 410 && <Button variant="secondary" compact onClick={retry}>重试读取</Button>}
  </div>;
}

export function PreviewLoading() {
  return <div role="status" className="grid gap-3 py-2" aria-label="正在读取预览">
    <span className="h-4 w-2/5 rounded bg-sidebar" />
    <span className="h-3 w-full rounded bg-sidebar" />
    <span className="h-3 w-4/5 rounded bg-sidebar" />
  </div>;
}

export function PreviewResource<T>({ endpoint, children, asset }: {
  asset?: 'source' | 'knowledge'; endpoint: string; children: (value: T) => ReactNode }) {
  const [revision, retry] = useState(0);
  const result = useResource<T>(endpoint, revision);
  const data = result.data as { deleted?: boolean; deleted_at?: string } | null;
  if (asset && (result.errorStatus === 404 || data?.deleted || data?.deleted_at)) {
    return <div className="rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] p-4 text-[13px] text-[#80551d]">
      <strong>{asset === 'source' ? '原资料已从材料库移除' : '这篇知识文档已删除'}</strong>
      <p className="mt-1.5 mb-0">历史文章与研究地图的主体内容依然完整可编辑，不受该已删引用影响。</p>
    </div>;
  }
  if (result.error) return <PreviewFailure status={result.errorStatus} message={result.error} retry={() => retry(revision + 1)} />;
  if (result.loading) return <PreviewLoading />;
  return result.data ? children(result.data) : null;
}
