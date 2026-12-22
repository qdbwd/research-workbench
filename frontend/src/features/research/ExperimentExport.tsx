import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, send } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Select } from '../../shared/ui/Select';
import { bytes, split } from '../sources/assets';
import { publishExperiment, runPath, type Attempt } from './experimentApi';
import { categories52, operationKey, runtimeErrorMessage } from './runtimeContract';

type Props = { taskId: string; run: Attempt; refresh: () => void; disabled?: string };
export function PromoteDialog({
  taskId,
  run: r,
  refresh,
  onClose,
  disabled,
}: Props & { onClose: () => void }) {
  const [name, setName] = useState(''),
    [category, setCategory] = useState('model'),
    [notes, setNotes] = useState(''),
    [tags, setTags] = useState('');
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const key = useRef<{ signature: string; id: string } | null>(null),
    request = useRef<AbortController | null>(null);
  const workspace = useWorkspace();
  useEffect(() => () => request.current?.abort(), []);
  async function submit() {
    if (request.current || disabled) return;
    const body = { name: name.trim(), category, notes: notes.trim(), tags: split(tags) };
    if (!body.name || Array.from(body.name).length > 160) {
      setError('请填写 1 至 160 字的资产名称。');
      return;
    }
    if (body.tags.length > 32 || body.tags.some((t) => Array.from(t).length > 80)) {
      setError('最多填写 32 个标签，每个标签最多 80 字。');
      return;
    }
    const c = new AbortController();
    request.current = c;
    setError('');
    setBusy(true);
    try {
      await send(
        runPath(taskId, r.id) + '/promote-export',
        { ...body, operation_id: operationKey(key, JSON.stringify([r.id, body])) },
        'POST',
        c.signal,
      );
      if (!c.signal.aborted) {
        workspace.refresh();
        publishExperiment({
          task_id: taskId,
          branch_id: r.branch_id,
          series_id: r.series_id,
          status: 'promoted',
        });
        refresh();
        onClose();
      }
    } catch (e) {
      if (!c.signal.aborted) {
        setError(runtimeErrorMessage(e));
        if (e instanceof ApiError && e.status === 409) refresh();
      }
    } finally {
      request.current = null;
      if (!c.signal.aborted) setBusy(false);
    }
  }
  return (
    <Dialog
      title="保存实验产出为数据与模型"
      size="medium"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            返回
          </Button>
          <Button disabled={busy || !!disabled} onClick={() => void submit()}>
            确认保存
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 gap-3">
        <span>将本轮暂存产出保存到资产仓，无需重新上传。</span>
        <label className="grid gap-1">
          资产名称
          <input value={name} maxLength={160} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="grid gap-1">
          分类
          <Select aria-label="资产分类" value={category} onValueChange={setCategory}>
            {['model', 'dataset', 'artifact'].map((k) => (
              <Select.Option key={k} value={k}>
                {categories52[k]}
              </Select.Option>
            ))}
          </Select>
        </label>
        <label className="grid gap-1">
          备注
          <textarea value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <label className="grid gap-1">
          标签（用逗号分隔）
          <input value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        {(error || disabled) && (
          <p role="alert" className="text-danger">
            {error || disabled}
          </p>
        )}
      </div>
    </Dialog>
  );
}
export function ExportCard({ taskId, run: r, refresh, disabled }: Props) {
  const [opened, open] = useState(false);
  const hint = useId();
  const ex = r.export_summary;
  const expires = ex?.expires_at;
  const [, wake] = useState(0);
  useEffect(() => {
    if (!expires || !ex?.can_promote) return;
    const remaining = Date.parse(expires) - Date.now();
    if (!(remaining > 0)) return;
    const timer = window.setTimeout(() => wake((x) => x + 1), Math.min(remaining + 1, 2147483647));
    return () => clearTimeout(timer);
  }, [expires, ex?.can_promote]);
  if (!ex) return null;
  const saved = !!ex.exported_asset_id,
    until = ex.expires_at ? Date.parse(ex.expires_at) : NaN,
    available = ex.can_promote && (!Number.isFinite(until) || until > Date.now()),
    left = Math.max(0, Math.ceil((until - Date.now()) / 3600000));
  return (
    <section className="grid min-w-0 gap-1.5 rounded-xl border border-line bg-canvas p-3">
      <strong>
        实验产出 ·{' '}
        {saved
          ? ex.promoted_by === 'agent'
            ? '由研发助手自动保存'
            : ex.promoted_by === 'user'
              ? '由你保存'
              : '已保存'
          : available
            ? '暂存中，可保存'
            : '已过期清理'}
      </strong>
      <span>
        {ex.file_count} 个文件 · {bytes(ex.bytes)}
        {available && Number.isFinite(left) ? ' · 剩余 ' + left + ' 小时' : ''}
      </span>
      {!!ex.sample_paths.length && <small>{ex.sample_paths.join('、')}</small>}
      {saved ? (
        <Link to="/sources?tab=assets">前往数据与模型资产仓 ↗</Link>
      ) : (
        <>
          <span id={hint}>
            {disabled ||
              (available
                ? '暂存最长 72 小时，保存后可在其他实验中复用。'
                : '超过 72 小时的未保存文件已清理。')}
          </span>
          <Button
            className="justify-self-start"
            compact
            disabled={!available || !!disabled}
            aria-describedby={hint}
            onClick={() => open(true)}
          >
            保存为数据与模型
          </Button>
        </>
      )}
      {opened && (
        <PromoteDialog
          taskId={taskId}
          run={r}
          refresh={refresh}
          disabled={disabled || (!available ? '暂存已失效' : '')}
          onClose={() => open(false)}
        />
      )}
    </section>
  );
}
