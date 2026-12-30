import { useEffect, useId, useState } from 'react';
import { api, messageOf, send } from '../api/api';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { ErrorBox } from './components';

type Counts = { matched: number; enqueued?: number; deleted?: number; skipped_protected?: number; skipped_pending?: number };
type Scope = { value: string; label: string; detail?: string };

const scopePayload = (kind: 'curator'|'ordinary'|undefined) => kind === 'curator' ? {job_type:'curator'} : kind === 'ordinary' ? {exclude_job_type:'curator'} : {};

export function HistoryCleanupDialog({ title, url, field, scopes, scopeKind, description, confirmLabel, onClose, onDone }: {
  title: string;
  url: string;
  field: 'scope' | 'mode';
  scopes: readonly [Scope, ...Scope[]];
  scopeKind?: 'curator' | 'ordinary';
  description?: string;
  confirmLabel: string;
  onClose: () => void;
  onDone: (result: Counts) => void;
}) {
  const radioGroup = useId();
  const [scope, setScope] = useState(scopes[0].value);
  const [preview, setPreview] = useState<{ scope: string; counts?: Counts; error?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const counts = preview?.scope === scope ? preview.counts : undefined;
  useEffect(() => {
    const controller = new AbortController();
    void api<Counts>(url, { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      [field]: scope, ...scopePayload(scopeKind), dry_run: true,
    }) }).then(result => {
      if (!controller.signal.aborted) setPreview({ scope, counts: result });
    }, failure => {
      if (!controller.signal.aborted) setPreview({ scope, error: messageOf(failure) });
    });
    return () => controller.abort();
  }, [field, scope, url, scopeKind]);

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      onDone(await send<Counts>(url, { [field]: scope, ...scopePayload(scopeKind), dry_run: false }));
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title={title} onClose={onClose} busy={busy} size="narrow" neutralBackdrop footer={<>
    <Button type="button" variant="secondary" compact disabled={busy} onClick={onClose}>取消</Button>
    <Button type="button" variant="danger" compact disabled={busy || !counts?.matched}
      onClick={() => void confirm()}>{busy ? '正在清理…' : confirmLabel}</Button>
  </>}>
    <div className="space-y-2.5 text-[13px]">
      {description && <p className="m-0 leading-relaxed text-control">{description}</p>}
      {scopes.length > 1 && scopes.map(item => <label key={item.value}
        className="m-0 flex cursor-pointer flex-row items-start gap-2 rounded-xl border border-line p-3">
        <input type="radio" name={radioGroup} className="mt-0.5 size-4 shrink-0 accent-brand"
          checked={scope === item.value} disabled={busy} onChange={() => { setPreview(undefined); setScope(item.value); setError(''); }} />
        <span><strong>{item.label}</strong>{item.detail && <span className="block text-xs font-normal text-muted">{item.detail}</span>}</span>
      </label>)}
      <div className="rounded-xl border border-line bg-canvas p-3 text-xs" role="status">
        {counts ? <>本次预计清理 <strong>{counts.matched} 条</strong>
          {(counts.skipped_protected ?? counts.skipped_pending ?? 0) > 0 &&
            <> · 跳过 {counts.skipped_protected ?? counts.skipped_pending} 条受保护记录</>}</>
          : preview?.scope === scope && preview.error ? '未能读取清理预估。' : '正在核对可清理记录…'}
      </div>
      <ErrorBox message={error || (preview?.scope === scope ? preview.error : undefined)} />
    </div>
  </Dialog>;
}
