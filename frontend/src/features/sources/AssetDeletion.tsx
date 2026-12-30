import { useState } from 'react';
import { messageOf, send, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { Dialog } from '../../shared/ui/Dialog';

type Preview = {
  version: string;
  eligible: boolean;
  blockers: string[];
  counts: { delete: number; keep: number };
  reasons: string[];
};

/** 删除确认基于当前依赖预览；请求只登记作业，页面离开后清理仍会继续。 */
export function AssetDeletionDialog({
  kind,
  identity,
  title,
  conversationId,
  onClose,
  onDeleted,
}: {
  kind: 'source' | 'delivery' | 'knowledge' | 'run';
  identity: string;
  title: string;
  conversationId?: string | null;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const { refresh } = useWorkspace();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const query = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : '';
  const base = `/api/assets/${kind}/${identity}`;
  const preview = useResource<Preview>(`${base}/deletion-preview${query}`, revision);
  const label = { source: '材料', delivery: '已交付文件', knowledge: '知识文章', run: '运行记录' }[
    kind
  ];
  async function remove() {
    if (!preview.data?.eligible || preview.loading || preview.error || busy) return;
    setBusy(true);
    setError('');
    try {
      await send(`${base}/deletion${query}`, { expected_version: preview.data.version });
      refresh();
      onClose();
      onDeleted?.();
    } catch (failure) {
      setError(messageOf(failure));
      setRevision((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }
  const recheck = Boolean(error || preview.error || preview.data?.blockers.length);
  return (
    <Dialog title={`删除${label}`} busy={busy} confirmation onClose={onClose} footer={<>
      <Button variant="secondary" compact disabled={busy} onClick={onClose}>取消</Button>
      {recheck && <Button className="button-quiet" compact disabled={busy || preview.loading}
        onClick={() => { setError(''); setRevision(value => value + 1); }}>重新核对</Button>}
      <Button variant="danger" compact
        disabled={busy || preview.loading || Boolean(preview.error) || !preview.data?.eligible}
        onClick={() => void remove()}>
        {busy ? '正在登记…' : kind === 'delivery' ? '确认删除文件' : `确认删除${label}`}
      </Button>
    </>}>
      <p className="break-words">删除“{title}”。</p>
      {preview.loading ? <Loading /> : preview.data && <>
        <dl className="m-0 flex rounded-lg border border-line bg-canvas px-3 py-2">
          <dt>{kind === 'run' ? '包含主任务与子任务' : '将被删除的版本数'}：</dt>
          <dd className="m-0 font-semibold">{preview.data.counts.delete}</dd>
        </dl>
        {preview.data.reasons.map(reason => <p key={reason} className="text-xs text-muted">{reason}</p>)}
        {kind === 'run' && preview.data.blockers.length > 0 &&
          <ErrorBox message="任务尚未结束，或仍有等待回答、审批、执行及接续依赖。请先处理任务后再删除。" />}
        {kind !== 'run' && preview.data.blockers.map(reason => <ErrorBox key={reason} message={reason} />)}
      </>}
      <ErrorBox message={error || preview.error} />
      <p className="text-xs text-muted">确认后从列表移除，后台完成清理。若清理失败，可在「系统与维护」中重试。</p>
      {kind === 'delivery' && <p className="text-xs text-muted">
        这里只管理交付时的固定副本，工作区中的原工作文件另行管理。
      </p>}
    </Dialog>
  );
}
