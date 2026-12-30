import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { messageOf, send } from '../api/api';
import { useWorkspace } from '../state/workspace';
import type { VersionFallback } from '../types/types';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { ErrorBox } from './components';

export function VersionNotice({ item }: { item: VersionFallback & { version: number } }) {
  return item.requested_version_missing ? <p role="status"
    className="rounded-lg border border-[#e3cd99] bg-[#fff8e8] px-3 py-2 text-sm text-[#79521b]">
    引用的历史版本已被清理，当前为你展示最新版本 V{item.version}。
  </p> : null;
}

export function DeleteRecord({ path, review, subtle = false, onDeleted, disabled }: {
  path: string; review?: boolean; subtle?: boolean; onDeleted?: () => void; disabled?: boolean;
}) {
  const { refresh } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await send<{ id: string; deleted: boolean; version_id?: string; remaining_versions?: number }>(
        path, undefined, 'DELETE',
      );
      setOpen(false);
      onDeleted?.();
      refresh();
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }
  return <>
    <Button type="button" variant={subtle ? 'subtleDanger' : 'danger'} compact disabled={disabled || busy}
      onClick={() => { setError(''); setOpen(true); }}>{subtle && <Trash2 size={14} aria-hidden="true" />}{review ? '删除' : '删除此版本'}</Button>
    {open && <Dialog title={review ? '删除审阅记录？' : '删除此版本？'} busy={busy}
      onClose={() => setOpen(false)} footer={<>
        <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={() => void remove()}>确认删除</Button>
      </>}>
      <p>{review ? '仅删除此审阅记录，不会影响已发布的知识文章。删除后不可恢复。'
        : '删除后不可恢复，已引用该旧版本的链接将自动降级展示最新版本。'}</p>
      <ErrorBox message={error} />
    </Dialog>}
  </>;
}
