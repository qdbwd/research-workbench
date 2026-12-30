import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, Trash2 } from 'lucide-react';
import { send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import {
  root,
  bytes,
  categories,
  providers,
  useAction,
  type Asset,
  type Downloads,
  useAssetDetail,
} from './assets';
import {
  actions,
  card,
  Chips,
  clampPercent,
  main,
  meta,
  Retry,
  title,
  Track,
  warning,
} from './AssetControls';
import { EditDialog, RemovalDialog } from './AssetDialogs';

function Sample({ id }: { id: string }) {
  const [tick, reload] = useState(0);
  const { data, error } = useAssetDetail(root + '/' + encodeURIComponent(id), tick);
  if (error) return <Retry error={error} retry={() => reload((t) => t + 1)} />;
  if (!data) return <Loading />;
  const { preview_json: p, active_usages: used } = data;
  const columns = p.columns ?? [],
    rows = p.rows?.slice(0, 5) ?? [];
  const table =
    'max-h-80 min-w-0 max-w-full overflow-auto rounded-lg border border-line [&_table]:w-full [&_table]:border-collapse [&_th]:bg-canvas [&_th]:font-semibold [&_th]:text-control [&_tr:not(:last-child)]:border-b [&_tr]:border-line [&_th]:text-left [&_td]:align-top [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap [&_:is(td,th)]:px-2.5 [&_:is(td,th)]:py-1.5';
  return (
    <div className="mt-3 flex w-full min-w-0 flex-col gap-2 border-t border-line pt-3 text-xs">
      {!!used.length && (
        <div className={warning}>
          实验占用中：
          {used
            .map((u) => u.label)
            .filter(Boolean)
            .join('、') || '在途实验'}
          ，实验结束或取消前禁止清理或删除。
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-2 text-muted">
        <span>
          历史实验引用：{data.history_reference_count} 次
          {!!data.tags.length && ' · 标签：' + data.tags.join('、')}
        </span>
        <span className="font-mono" title={data.content_sha256}>
          SHA-256: {data.content_sha256.slice(0, 16)}…
        </span>
      </div>
      {data.origin_uri && <span className="font-mono text-muted">{data.origin_uri}</span>}
      {p.sample_unavailable || (p.truncated && !p.files) ? (
        <span>
          该文件结构超出轻量抽样阈值，仅展示元数据与校验指纹
          {columns.length ? '（' + columns.length + ' 列）' : ''}。
        </span>
      ) : columns.length ? (
        <>
          <span>
            <strong>
              {rows.length
                ? '轻量抽样预览（前 ' + rows.length + ' 行）'
                : '仅有表头，暂无可预览的数据行'}
            </strong>
            {p.row_count != null && ' · 共 ' + p.row_count + ' 行'} · {columns.length} 列
          </span>
          <div className={table}>
            <table>
              <thead>
                <tr>
                  {columns.map((c, i) => (
                    <th key={i}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {columns.map((c, k) => {
                      const v = Array.isArray(r) ? r[k] : r && Object.hasOwn(r, c) ? r[c] : null;
                      return (
                        <td key={k}>
                          {v == null ? (
                            <i className="text-muted">null</i>
                          ) : typeof v === 'object' ? (
                            JSON.stringify(v)
                          ) : (
                            String(v)
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : p.files ? (
        <>
          <span>
            文件清单摘要 · 共 {data.file_count} 个文件{p.truncated && '（已截断展示前段）'}
          </span>
          <div className={table}>
            <table>
              <thead>
                <tr>
                  <th>相对路径</th>
                  <th className="text-right!">大小</th>
                </tr>
              </thead>
              <tbody>
                {p.files.map((f, i) => (
                  <tr key={i}>
                    <td className="font-mono">{f.path}</td>
                    <td className="text-right tabular-nums">{bytes(f.size)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <span className="text-muted">
          {data.status === 'evicted'
            ? '已清理本地文件，仅保留来源元数据与校验指纹。'
            : '二进制 / 单文件资产（' + (p.filename || data.name) + '），不作全文渲染。'}
        </span>
      )}
    </div>
  );
}

export function ComputeAssets({
  data,
  upload,
  queued,
  tell,
}: {
  data: Downloads;
  upload: () => void;
  queued: () => void;
  tell: (s: string) => void;
}) {
  const { vault, reason, full, changed } = data;
  const [params, setParams] = useSearchParams();
  const expanded = params.get('asset');
  const [category, categoryChange] = useState('all');
  const [status, statusChange] = useState('all');
  const [text, type] = useState(''),
    [query, search] = useState('');
  const composing = useRef(false);
  const [modal, open] = useState<{ asset: Asset; mode: 'edit' | 'evict' | 'delete' }>();
  const action = useAction();
  const selected = useRef<HTMLElement>(null);
  const [locationTick, locateAgain] = useState(0);
  const list = vault.data;
  const loaded = !!list;
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: 'nearest' });
  }, [expanded, loaded, locationTick]);
  if (!list) return vault.error ? null : <Loading />;
  const { items, quota: q } = list;
  const percent = (n: number) =>
    q.vault_quota_bytes > 0 ? clampPercent((100 * n) / q.vault_quota_bytes) : 0;
  const pct = percent(q.used_bytes + q.reserved_bytes);
  const warn = pct >= 85;
  const by = { dataset: 0, model: 0, package: 0 };
  let largest: Asset | undefined;
  for (const a of items)
    if (a.status === 'ready') {
      by[a.category] += a.byte_size;
      if (!largest || largest.byte_size < a.byte_size) largest = a;
    }
  const visible = items.filter(
    (a) =>
      (category === 'all' || a.category === category) &&
      (status === 'all' || a.status === status) &&
      [
        a.name,
        a.notes,
        ...a.tags,
        a.origin_uri,
        a.origin_type === 'upload' ? '本地上传' : a.origin_type === 'experiment' ? '实验产出' : providers[a.origin_type],
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  function expand(id?: string) {
    const next = new URLSearchParams(params);
    if (id) next.set('asset', id);
    else next.delete('asset');
    setParams(next, { replace: true });
  }
  function reset(locate = false) {
    type('');
    search('');
    categoryChange('all');
    statusChange(locate ? 'ready' : 'all');
    expand(locate ? largest?.id : undefined);
    if (locate && largest) {
      if (expanded === largest.id) locateAgain((t) => t + 1);
      tell('已定位最大就绪资产「' + largest.name + '」，请核对占用情况。');
    }
    if (locate && !largest) tell('当前没有可清理的已就绪本地文件');
  }
  function saved(message: string) {
    if (modal?.mode !== 'edit' && expanded === modal?.asset.id) expand();
    open(undefined);
    tell(message);
    changed();
  }
  return (
    <>
      <section
        aria-label="磁盘配额用量"
        className={
          'mb-4 flex min-w-0 flex-col gap-2.5 rounded-xl border px-4 py-3.5 text-[13px] leading-[1.6] tabular-nums ' +
          (full
            ? 'border-[#f5c2c0] bg-[#fef2f2]'
            : warn
              ? 'border-[#fde68a] bg-[#fffbeb]'
              : 'border-line bg-canvas')
        }
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            磁盘配额：<strong className="text-base font-semibold">{bytes(q.used_bytes)}</strong>{' '}
            已用{q.reserved_bytes > 0 && ' + ' + bytes(q.reserved_bytes) + ' 预占'} /{' '}
            {bytes(q.vault_quota_bytes)}（{pct > 0 && pct < 1 ? '<1' : Math.floor(pct)}
            %）
          </div>
          <StatusPill tone={full ? 'danger' : warn ? 'warning' : 'success'}>
            {full
              ? '配额已满 · 已拦截新写入'
              : warn
                ? '用量达到 85% · 建议清理闲置文件'
                : '可用 ' + bytes(q.available_bytes)}
          </StatusPill>
        </div>
        <Track
          percent={percent(q.used_bytes)}
          reserved={percent(q.reserved_bytes)}
          color={full ? 'bg-danger' : warn ? 'bg-[#d97706]' : 'bg-brand'}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            数据集 {bytes(by.dataset)} · 模型权重 {bytes(by.model)} · 其他数据包 {bytes(by.package)}
          </span>
          {warn ? (
            <Button compact variant="secondary" onClick={() => reset(true)}>
              定位最大闲置资产
            </Button>
          ) : (
            <span>绝不进入知识库检索 · 供实验只读挂卷</span>
          )}
        </div>
      </section>
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative w-full md:w-[250px]">
          <input
            type="search"
            className="pr-8 text-[13px]"
            aria-label="筛选数据与模型"
            placeholder="筛选名称、标签或来源…"
            value={text}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(e) => {
              composing.current = false;
              search(e.currentTarget.value);
            }}
            onChange={(e) => {
              type(e.target.value);
              if (!composing.current) search(e.target.value);
            }}
          />
          <Search
            size={15}
            className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Chips
            label="按分类筛选"
            value={category}
            choose={categoryChange}
            options={{ all: '全部分类', ...categories }}
          />
          <span className="mx-0.5 h-4 w-px bg-line max-md:hidden" />
          <Chips
            label="按状态筛选"
            value={status}
            choose={statusChange}
            options={{ all: '全部状态', ready: '已就绪', evicted: '已清理本地文件' }}
          />
        </div>
      </div>
      <ErrorBox message={action.error} />
      {expanded && !items.some((a) => a.id === expanded) && <p role="status">该资产已移除。</p>}
      {!items.length ? (
        <Empty title="还没有数据与模型资产">
          支持 8 MiB 分片上传本地大数据集或模型权重，也可从白名单站点拉取。
          <br />
          <Button
            compact
            variant="secondary"
            disabled={!!data.uploadReason}
            aria-describedby={data.uploadReason ? 'upload-limit' : undefined}
            onClick={upload}
          >
            上传首个数据/模型
          </Button>
        </Empty>
      ) : !visible.length ? (
        <Empty title="没有匹配的数据或模型资产">
          <Button compact variant="secondary" onClick={() => reset()}>
            清空筛选
          </Button>
        </Empty>
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-2.5">
          {visible.map((a) => {
            const ready = a.status === 'ready',
              local = a.origin_type === 'upload' || a.origin_type==='experiment' || !a.origin_uri;
            const why = a.origin_type==='experiment'?'实验产出无在线下载来源':local ? '本地上传资产无在线来源，需重新导入' : reason;
            const hint = 'redownload-' + a.id;
            return (
              <article
                aria-label={a.name}
                ref={expanded === a.id ? selected : null}
                className={card + (ready ? ' bg-white' : ' bg-[#fafafa]')}
                key={a.id}
              >
                <div className={main}>
                  <div className={title}>
                    <h3>{a.name}</h3>
                    <StatusPill tone={ready ? 'success' : 'neutral'}>
                      {ready ? '已就绪' : '已清理本地文件'}
                    </StatusPill>
                  </div>
                  <div className={meta}>
                    <span>分类：{categories[a.category]}</span>
                    <span>
                      来源：{a.origin_type === 'upload' ? '本地上传' : a.origin_type === 'experiment' ? '实验产出' : providers[a.origin_type]}
                    </span>
                    <span>
                      大小：{bytes(a.byte_size)}
                      {a.file_count > 1 && ' · ' + a.file_count + ' 个文件'}
                    </span>
                    {a.origin_ref && <span className="font-mono">版本：{a.origin_ref}</span>}
                    <span>创建：{new Date(a.created_at).toLocaleString('zh-CN')}</span>
                  </div>
                  {a.notes && <p className="m-0 mt-1 text-[12.5px] text-control">{a.notes}</p>}
                  {!ready && why && (
                    <p id={hint} className="m-0 mt-1.5 text-xs text-muted">
                      {why}
                    </p>
                  )}
                </div>
                <div className={actions}>
                  <Button
                    variant="secondary"
                    compact
                    aria-expanded={expanded === a.id}
                    onClick={() => expand(expanded === a.id ? undefined : a.id)}
                  >
                    {expanded === a.id ? '收起抽样' : '查看抽样'}
                  </Button>
                  <Button
                    variant="secondary"
                    compact
                    onClick={() => open({ asset: a, mode: 'edit' })}
                  >
                    编辑备注
                  </Button>
                  {ready ? (
                    <Button
                      variant="secondary"
                      compact
                      onClick={() => open({ asset: a, mode: 'evict' })}
                    >
                      清理本地文件
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      compact
                      disabled={!!why || action.busy}
                      aria-describedby={why ? hint : undefined}
                      onClick={() =>
                        action.run(
                          (signal) =>
                            send(
                              root + '/' + encodeURIComponent(a.id) + '/redownload',
                              { operation_id: crypto.randomUUID() },
                              'POST',
                              signal,
                            ),
                          queued,
                          data.reload,
                        )
                      }
                    >
                      {local ? '需重新导入' : '重新拉取'}
                    </Button>
                  )}
                  <Button
                    variant="subtleDanger"
                    compact
                    onClick={() => open({ asset: a, mode: 'delete' })}
                  >
                    <Trash2 size={14} aria-hidden="true" />彻底删除
                  </Button>
                </div>
                {expanded === a.id && (
                  <Sample key={a.content_sha256 + a.status + a.tags.join(',')} id={a.id} />
                )}
              </article>
            );
          })}
        </div>
      )}
      {modal &&
        (modal.mode === 'edit' ? (
          <EditDialog
            asset={modal.asset}
            close={() => open(undefined)}
            saved={saved}
            reload={data.reload}
          />
        ) : (
          <RemovalDialog
            asset={modal.asset}
            evict={modal.mode === 'evict'}
            reload={data.reload}
            close={() => open(undefined)}
            saved={saved}
          />
        ))}
    </>
  );
}
