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

export function PreviewResource<T>({ endpoint, children }: { endpoint: string; children: (value: T) => ReactNode }) {
  const [revision, retry] = useState(0);
  const result = useResource<T>(endpoint, revision);
  if (result.error) return <PreviewFailure status={result.errorStatus} message={result.error} retry={() => retry(revision + 1)} />;
  if (result.loading) return <PreviewLoading />;
  return result.data ? children(result.data) : null;
}
