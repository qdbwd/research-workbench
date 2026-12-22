import { useEffect, useId, useState } from 'react';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { api, messageOf } from '../../shared/api/api';
import { bytes, root, type Asset, type Inventory } from '../sources/assets';
import type { Detail } from './experimentApi';
import {
  mountProblem,
  mountsInput,
  modeName,
  profileName,
  states,
  useCatalog,
  type Mode,
  type MountInput,
} from './runtimeContract';

export function GpuNote({ profile }: { profile?: string }) {
  const c = useCatalog();
  return c?.profiles?.find((p) => p.id === profile)?.gpu && c.gpu?.low_vram_warning ? (
    <div className="rounded-xl border border-[#eed7ab] bg-[#fef8ec] p-3 text-xs text-[#80551d]">
      显存偏低或向量服务正在使用显卡。建议减小每批样本数；实验不会自动暂停向量服务。
    </div>
  ) : null;
}
function AssetFields({ series }: { series: Detail }) {
  const [items, set] = useState<Asset[] | null>(null),
    [error, setError] = useState(''),
    [reload, again] = useState(0);
  const [mounts, update] = useState(() => mountsInput(series.asset_mounts)),
    [selection, select] = useState('');
  useEffect(() => {
    const c = new AbortController();
    setError('');
    set(null);
    void (async () => {
      const all: Asset[] = [];
      for (let offset = 0; ;) {
        const p = await api<Inventory>(root + '?limit=100&offset=' + offset, { signal: c.signal });
        if (!Array.isArray(p.items)) throw new Error('资产仓暂不可读。');
        all.push(...p.items);
        offset += p.items.length;
        if (offset >= p.total || !p.items.length) break;
      }
      if (!c.signal.aborted) set(all);
    })().catch((e) => {
      if (!c.signal.aborted) setError(messageOf(e));
    });
    return () => c.abort();
  }, [reload]);
  const selected = items?.find((x) => x.id === selection),
    snapshots = new Map(series.asset_mounts?.map((m) => [m.asset_id, m])),
    inventory = new Map(items?.map((a) => [a.id, a]));
  // 优先用当前目录的同一条记录；历史资产不在目录内时仍可依据其快照识别同内容挂载。
  const checked = mounts.map((m) => {
    const asset = inventory.get(m.asset_id),
      snapshot = snapshots.get(m.asset_id);
    return asset
      ? { ...m, storage_kind: asset.storage_kind, content_sha256: asset.content_sha256 }
      : { ...m, storage_kind: snapshot?.storage_kind, content_sha256: snapshot?.asset_sha256 };
  });
  const problem = mountProblem(checked);
  function statusNote(id: string) {
    const asset = inventory.get(id);
    const snapshot = snapshots.get(id);
    const status =
      asset?.status ??
      (items !== null && snapshot?.current_status === 'ready'
        ? 'missing'
        : snapshot?.current_status);
    if (status === 'evicted') return '本地文件已清理，可在资产仓重新下载。';
    if (status === 'deleted' || status === 'missing') return '原资产已删除，仅保留历史快照。';
    return '';
  }
  function add() {
    if (!selected || selected.status !== 'ready' || mounts.length >= 16) return;
    const base =
      selected.name
        .normalize('NFKD')
        .replace(/[^a-zA-Z0-9_.-]+/g, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^[^a-zA-Z0-9]+/, '')
        .slice(0, 54) || 'asset';
    let alias = base;
    for (let i = 2; mounts.some((x) => x.alias === alias); i++) alias = base + '-' + i;
    update([...mounts, { asset_id: selected.id, alias, visibility: 'shared' }]);
    select('');
  }
  function setRow(i: number, patch: Partial<MountInput>) {
    update(mounts.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  }
  return (
    <section className="grid min-w-0 gap-2">
      <strong>挂载的数据与模型资产</strong>
      <span className="text-xs text-muted">
        使用资产仓中的就绪资产，只读挂载。每个别名决定实验中的访问路径。
      </span>
      {error ? (
        <div role="alert">
          {error}{' '}
          <Button type="button" compact variant="secondary" onClick={() => again((v) => v + 1)}>
            重试读取资产
          </Button>
        </div>
      ) : items === null ? (
        '正在读取资产仓…'
      ) : !items.length ? (
        '资产仓暂无可挂载资产。'
      ) : null}
      <div className="flex min-w-0 flex-wrap gap-2">
        <Select
          aria-label="选择挂载资产"
          value={selection}
          onValueChange={select}
          disabled={!items?.length || mounts.length >= 16}
        >
          <Select.Option value="" disabled>
            选择数据或模型
          </Select.Option>
          {items?.map((a) => (
            <Select.Option key={a.id} value={a.id} disabled={a.status !== 'ready'}>
              {a.name} ·{' '}
              {a.status === 'ready' ? bytes(a.byte_size) : '本地文件已清理，需先去资产仓重新下载'}
            </Select.Option>
          ))}
        </Select>
        <Button
          type="button"
          compact
          variant="secondary"
          disabled={!selected || selected.status !== 'ready' || mounts.length >= 16}
          onClick={add}
        >
          添加挂载
        </Button>
      </div>
      {mounts.map((m, i) => (
        <div
          key={i}
          className="grid min-w-0 gap-2 rounded-xl border border-line p-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto]"
        >
          <span className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            {inventory.get(m.asset_id)?.name ??
              snapshots.get(m.asset_id)?.asset_name_snapshot ??
              '历史资产'}
            {statusNote(m.asset_id) && (
              <small className="text-muted">{statusNote(m.asset_id)}</small>
            )}
          </span>
          <input
            aria-label={'挂载别名 ' + (i + 1)}
            value={m.alias}
            maxLength={64}
            onChange={(e) => setRow(i, { alias: e.target.value })}
          />
          <Select
            aria-label={'挂载可见性 ' + (i + 1)}
            value={m.visibility}
            onValueChange={(v) => setRow(i, { visibility: v as MountInput['visibility'] })}
          >
            <Select.Option value="shared">公开输入</Select.Option>
            <Select.Option value="verifier_only">仅裁判可见</Select.Option>
          </Select>
          <Button
            compact
            type="button"
            variant="secondary"
            onClick={() => update(mounts.filter((_, n) => n !== i))}
          >
            移除挂载
          </Button>
        </div>
      ))}
      <small>
        已挂载 {mounts.length} / 16 项{mounts.length >= 16 ? '，已达上限。' : ''}
      </small>
      {problem && (
        <span role="alert" className="text-danger">
          {problem}
        </span>
      )}
      <input type="hidden" name="asset_mounts" value={JSON.stringify(checked)} />
    </section>
  );
}
export { AssetFields };
export function RuntimeFields({ series: s }: { series: Detail }) {
  const cat = useCatalog(),
    [profile, setProfile] = useState(s.runtime_profile ?? 'cpu-lite'),
    [mode, setMode] = useState<Mode>(s.verifier_mode ?? 'cpu-lite');
  const [timeout, setTimeoutValue] = useState(String(s.timeout_seconds)),
    [notice, setNotice] = useState('');
  const hint = useId();
  const profiles = cat?.profiles ?? [],
    p = profiles.find((x) => x.id === profile);
  const maxTimeout = p?.max_timeout_seconds ?? Math.max(120, s.timeout_seconds);
  function change(id: string) {
    const next = profiles.find((x) => x.id === id);
    if (!next || next.availability !== 'ready') return;
    setProfile(id);
    if (id === 'cpu-lite') setMode('cpu-lite');
    setNotice('');
    const v = Number(timeout);
    if (!/^\d+$/.test(timeout) || v < next.min_timeout_seconds || v > next.max_timeout_seconds) {
      setTimeoutValue(String(next.default_timeout_seconds));
      setNotice('原超时不在新环境的范围内，已调整为 ' + next.default_timeout_seconds + ' 秒。');
    }
  }
  return (
    <>
      <label>
        运行环境
        <Select
          aria-label="运行环境"
          value={profile}
          onValueChange={change}
          disabled={!profiles.length}
        >
          {!p && (
            <Select.Option value={profile} disabled>
              {profileName(cat, profile)}
            </Select.Option>
          )}
          {profiles.map((x) => (
            <Select.Option key={x.id} value={x.id} disabled={x.availability !== 'ready'}>
              {x.display_name}
              {x.availability !== 'ready' ? ' · ' + states[x.availability] : ''}
              {x.availability !== 'ready' &&
                x.unavailable_reason &&
                /^[\u3400-\u9fff，。；：、（）\s\d]+$/.test(x.unavailable_reason) &&
                '：' + x.unavailable_reason}
            </Select.Option>
          ))}
        </Select>
      </label>
      <input type="hidden" name="runtime_profile" value={profile} />
      {p && (
        <small>
          {p.description} · 内存 {bytes(p.memory_mb * 1024 ** 2)} · 最多产出{' '}
          {bytes(p.max_output_mb * 1024 ** 2)}
        </small>
      )}
      <GpuNote profile={profile} />
      <label>
        阶段 2 裁判模式
        <Select
          aria-label="阶段 2 裁判模式"
          aria-describedby={profile === 'cpu-lite' ? hint : undefined}
          name="verifier_mode"
          value={mode}
          onValueChange={(v) => setMode(v as Mode)}
        >
          <Select.Option value="cpu-lite">{modeName('cpu-lite')}</Select.Option>
          <Select.Option value="same-profile" disabled={profile === 'cpu-lite'}>
            {modeName('same-profile')}
          </Select.Option>
        </Select>
      </label>
      {profile === 'cpu-lite' && (
        <small id={hint}>轻量环境本身即为裁判环境，无需另选同一环境。</small>
      )}
      <label>
        单轮硬超时（{p?.min_timeout_seconds ?? 1}–{maxTimeout} 秒）
        <input
          type="number"
          name="timeout"
          min={p?.min_timeout_seconds ?? 1}
          max={maxTimeout}
          value={timeout}
          onChange={(e) => setTimeoutValue(e.target.value)}
        />
      </label>
      {notice && <span role="status">{notice}</span>}
    </>
  );
}
