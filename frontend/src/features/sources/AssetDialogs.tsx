import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { api, ApiError, send } from '../../shared/api/api';
import { Dialog } from '../../shared/ui/Dialog';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading } from '../../shared/ui/components';
import {
  bytes,
  categories,
  GB,
  root,
  split,
  useAction,
  useAssetDetail,
  type Asset,
  type Category,
  type Detail,
  type Quota,
} from './assets';
import { Chips, dialogFields, fields, info, pair, Retry, Track, warning } from './AssetControls';

type Close = { close: () => void };
type Props = Close & { asset: Asset; saved: (message: string) => void; reload: () => void };
const stale = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 409);
const cancel = (close: () => void, busy = false) => (
  <Button variant="secondary" disabled={busy} onClick={close}>
    取消
  </Button>
);

export function UploadDialog({
  quota,
  close,
  changed,
  tell,
}: Close & { quota: Quota; changed: () => void; tell: (s: string) => void }) {
  const [file, pick] = useState<File>();
  const [name, rename] = useState(''),
    [tags, tag] = useState(''),
    [notes, note] = useState('');
  const [category, choose] = useState<Category>('dataset');
  const [progress, set] = useState({ done: 0, total: 0 });
  const action = useAction();
  const upload = useRef<string>('');
  function discard() {
    const path = upload.current;
    upload.current = '';
    if (path)
      void api(path, { method: 'DELETE', keepalive: true })
        .catch(() => tell('上传已中止，未能确认临时分片清理结果，请稍后检查配额。'))
        .finally(changed);
  }
  const cleanup = useRef(discard);
  useEffect(() => {
    cleanup.current = discard;
  });
  useEffect(() => () => cleanup.current(), []);
  function validate(f?: File) {
    if (!f?.size) return '请选择非空文件。';
    if (f.size > 4 * GB) return '文件超出单资产 4 GB 上传上限，请先切分。';
    if (f.size > quota.available_bytes)
      return (
        '文件超出当前剩余磁盘配额（' + bytes(quota.available_bytes) + '），请先清理闲置本地文件。'
      );
    return '';
  }
  function start() {
    const error = validate(file) || (!name.trim() ? '请填写展示名称后再开始上传。' : '');
    if (!file || error) {
      action.setError(error);
      return;
    }
    set({ done: 0, total: 0 });
    void action.run(
      async (signal) => {
        // 初始化可能已预占空间。即使弹窗关闭也要等回执，拿到会话号后才能释放。
        const session = await send<{
          upload_id: string;
          chunk_size: number;
          total_chunks: number;
          expires_at: string;
        }>(root + '/uploads', {
          filename: file.name,
          expected_bytes: file.size,
          name: name.trim(),
          category,
          notes: notes.trim(),
          tags: split(tags),
        });
        const path = root + '/uploads/' + encodeURIComponent(session.upload_id);
        upload.current = path;
        if (signal.aborted) {
          cleanup.current();
          return;
        }
        const { total_chunks: total, chunk_size: size } = session;
        set({ total, done: 0 });
        for (let i = 0; i < total; i++) {
          signal.throwIfAborted();
          await api(path + '/chunks/' + i, {
            signal,
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file.slice(i * size, Math.min(file.size, (i + 1) * size)),
          });
          signal.throwIfAborted();
          set({ total, done: i + 1 });
        }
        await send<Detail>(path + '/complete', {}, 'POST', signal);
        upload.current = '';
      },
      () => {
        close();
        tell('分片上传合并校验完成，已入库「数据与模型」');
        changed();
      },
      (e) => {
        if (upload.current) cleanup.current();
        else if (stale(e)) changed();
      },
    );
  }
  const { total, done } = progress;
  return (
    <Dialog
      title="分片上传数据与模型（8 MiB / 片）"
      neutralBackdrop
      size="compact"
      onClose={close}
      footer={
        <>
          {cancel(close)}
          <Button
            disabled={action.busy}
            aria-describedby={action.busy ? 'upload-progress' : undefined}
            onClick={start}
          >
            {action.busy ? '上传中…' : '开始分片上传'}
          </Button>
        </>
      }
    >
      <ErrorBox message={action.error} />
      <fieldset disabled={action.busy} className={dialogFields}>
        <label className="cursor-pointer justify-items-center rounded-xl border border-dashed border-line bg-canvas px-4 py-5 text-center focus-within:outline-2 focus-within:outline-brand">
          <Upload size={24} strokeWidth={1.75} />
          <strong>点击选择本地文件</strong>
          <span className="text-xs text-muted">
            支持 .parquet / .csv / .jsonl / .safetensors / .gguf / .zip / .tar.gz · 单资产上限 4 GB
          </span>
          {file && (
            <span className="min-w-0 text-xs">
              已选：{file.name}（{bytes(file.size)}）
            </span>
          )}
          <input
            aria-label="选择数据或模型文件"
            type="file"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              pick(f);
              rename(f.name);
              action.setError(validate(f));
              e.target.value = '';
            }}
          />
        </label>
        <label>
          展示名称（必填）
          <input maxLength={200} value={name} onChange={(e) => rename(e.target.value)} />
        </label>
        <div>
          资产分类
          <Chips label="资产分类" options={categories} value={category} choose={choose} />
        </div>
        <div className={pair}>
          <label>
            标签（逗号分隔，可选）
            <input
              value={tags}
              onChange={(e) => tag(e.target.value)}
              placeholder="如 Parquet, 评测集"
            />
          </label>
          <label>
            备注说明（可选）
            <input
              maxLength={4000}
              value={notes}
              onChange={(e) => note(e.target.value)}
              placeholder="用途或版本说明…"
            />
          </label>
        </div>
        {action.busy && (
          <div role="status" id="upload-progress" className={info}>
            {total
              ? done === total
                ? '正在校验指纹与抽样…'
                : '正在分片上传…'
              : '正在申请上传空间…'}
            {!!total && (
              <>
                {' '}
                第 {done} / {total} 片（{Math.round((100 * done) / total)}%）
                <Track percent={(100 * done) / total} />
              </>
            )}
          </div>
        )}
      </fieldset>
    </Dialog>
  );
}

export function EditDialog({ asset, close, saved, reload }: Props) {
  const [name, rename] = useState(asset.name),
    [tags, tag] = useState(asset.tags.join(', ')),
    [notes, note] = useState(asset.notes);
  const action = useAction();
  function save() {
    if (!name.trim()) return action.setError('请填写展示名称。');
    void action.run(
      (signal) =>
        send(
          root + '/' + encodeURIComponent(asset.id),
          { name: name.trim(), tags: split(tags), notes: notes.trim() },
          'PATCH',
          signal,
        ),
      () => saved('资产元信息已更新'),
      (e) => {
        if (stale(e)) reload();
      },
    );
  }
  return (
    <Dialog
      title="编辑资产元信息"
      neutralBackdrop
      size="compact"
      onClose={close}
      busy={action.busy}
      footer={
        <>
          {cancel(close, action.busy)}
          <Button disabled={action.busy} onClick={save}>
            保存修改
          </Button>
        </>
      }
    >
      <ErrorBox message={action.error} />
      <fieldset className={dialogFields} disabled={action.busy}>
        <label>
          展示名称
          <input maxLength={200} value={name} onChange={(e) => rename(e.target.value)} />
        </label>
        <label>
          标签（逗号分隔）
          <input value={tags} onChange={(e) => tag(e.target.value)} />
        </label>
        <label>
          备注说明
          <textarea
            rows={3}
            maxLength={4000}
            value={notes}
            onChange={(e) => note(e.target.value)}
          />
        </label>
        <span className="text-xs text-muted">
          为保证实验可复现，仅允许编辑展示元信息，不可原地篡改文件内容或 SHA-256 指纹。
        </span>
      </fieldset>
    </Dialog>
  );
}

export function RemovalDialog({ asset, evict, close, saved, reload }: Props & { evict: boolean }) {
  const path = root + '/' + encodeURIComponent(asset.id);
  const [tick, next] = useState(0);
  const { data: d, error } = useAssetDetail(path, tick);
  const [referenced, keepHistory] = useState(false);
  const [occupied, block] = useState(false);
  const action = useAction();
  const history = !evict && (!!d?.history_reference_count || referenced);
  const blocked = !!d?.active_usages.length || occupied;
  // can_redownload 表示当前能否发起重拉，ready 资产需按来源判断清理后的恢复能力。
  const restorable = d && d.origin_type !== 'upload' && d.origin_type !== 'experiment' && Boolean(d.origin_uri);
  function remove() {
    if (!d || blocked) return;
    const operation_id = crypto.randomUUID();
    void action.run(
      (signal) =>
        send<{ freed_bytes: number; mode?: string }>(
          evict
            ? path + '/evict'
            : path +
                '?operation_id=' +
                operation_id +
                (history ? '&confirm_with_references=true' : ''),
          evict ? { operation_id } : undefined,
          evict ? 'POST' : 'DELETE',
          signal,
        ),
      (r) =>
        saved(
          (evict
            ? '已清理本地文件'
            : r.mode === 'tombstone'
              ? '已移除并保留历史只读摘录'
              : '已彻底删除资产记录') +
            '，释放 ' +
            bytes(r.freed_bytes),
        ),
      (e) => {
        if (e instanceof ApiError && e.code === 'asset_has_history_references') keepHistory(true);
        if (e instanceof ApiError && e.code === 'asset_in_use') block(true);
        if (stale(e)) reload();
      },
    );
  }
  return (
    <Dialog
      title={evict ? '确认清理本地文件' : '彻底删除资产记录'}
      neutralBackdrop
      size="compact"
      busy={action.busy}
      onClose={close}
      footer={
        <>
          {cancel(close, action.busy)}
          {d && (
            <Button
              disabled={blocked || action.busy}
              aria-describedby={blocked ? 'asset-block' : undefined}
              variant={evict && restorable ? 'primary' : 'danger'}
              onClick={remove}
            >
              {evict
                ? '确认清理本地文件'
                : history
                  ? '确认删除（保留历史只读摘录）'
                  : '确认彻底删除'}
            </Button>
          )}
        </>
      }
    >
      {error ? (
        <Retry error={error} retry={() => next((t) => t + 1)} />
      ) : !d ? (
        <Loading />
      ) : (
        <div className={fields}>
          <span>
            确认{evict ? '清理' : '彻底删除'}「<strong>{d.name}</strong>」
            {evict ? '的本地文件' : ''}？
          </span>
          {blocked ? (
            <div id="asset-block">
              <ErrorBox
                message={
                  '资产正被' +
                  (d.active_usages
                    .map((x) => x.label)
                    .filter(Boolean)
                    .join('、') || '实验或重拉任务') +
                  '占用，结束或取消前禁止清理或删除。'
                }
              />
            </div>
          ) : (
            <>
              <ErrorBox message={action.error} />
              {evict ? (
                !restorable ? (
                  <ErrorBox
                    message={
                      '该资产为本地上传或无在线来源。清理后最多释放 ' +
                      bytes(d.byte_size) +
                      '，无法自动重新拉取，后续需重新上传。'
                    }
                  />
                ) : (
                  <div className={info}>
                    清理后最多释放 {bytes(d.byte_size)} 本地空间，保留记录、来源地址与 SHA-256
                    指纹，可点击「重新拉取」恢复。
                  </div>
                )
              ) : (
                <div className={history ? warning : 'text-control'}>
                  {history
                    ? '该资产曾被' +
                      (d.history_reference_count ? d.history_reference_count + '个' : '') +
                      '历史实验引用。历史指标与结论不受影响，仅保留只读摘录，无法原样复现。'
                    : ''}
                  {d.status === 'evicted'
                    ? '本地文件此前已清理（本次释放 0 B）'
                    : '将删除本地文件，最多释放 ' + bytes(d.byte_size)}
                  ，并从列表移除。此操作不可撤销。
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
