import { useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Trash2 } from 'lucide-react';
import { usePagedResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { Switch } from '../../shared/ui/Switch';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { base, reasonText, toolLabel, type AuditItem, type Overview } from './externalMcpApi';

function AuditTable({ items }: { items: AuditItem[] }) {
  return (
    <div className="max-h-[360px] w-full min-w-0 overflow-auto overscroll-contain rounded-[10px] border border-line">
      <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px] tabular-nums [&_th]:sticky [&_th]:top-0 [&_th]:bg-canvas [&_th]:font-medium [&_th]:whitespace-nowrap [&_th]:text-muted [&_th]:px-[11px] [&_th]:py-[9px] [&_td]:border-t [&_td]:border-line [&_td]:px-[11px] [&_td]:py-2.5 [&_td]:align-top">
        <thead>
          <tr>
            <th>时间</th>
            <th>来源与场景</th>
            <th>调用能力</th>
            <th>操作对象</th>
            <th>结果与拦截原因</th>
            <th className="text-right">耗时</th>
          </tr>
        </thead>
        <tbody>
          {items.map((a) => (
            <tr key={a.id} className="hover:bg-canvas">
              <td className="whitespace-nowrap text-muted">
                {new Date(a.created_at).toLocaleString('zh-CN')}
              </td>
              <td>
                <strong className="font-medium whitespace-nowrap">{a.client_label}</strong>
                <div className="text-[11px] whitespace-nowrap text-muted">
                  {a.mode === 'delegation' ? '委派编码' : '桌面端直连'}
                </div>
              </td>
              <td>
                {toolLabel(a.tool_name)}
                <div className="font-mono text-[11px] whitespace-nowrap text-muted">{a.tool_name}</div>
              </td>
              <td className="font-mono text-[11.5px] whitespace-nowrap text-control">{a.target_summary || '—'}</td>
              <td>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-control">
                  {a.outcome === 'ok' ? (
                    <StatusPill tone="success">成功</StatusPill>
                  ) : a.outcome === 'blocked' ? (
                    <StatusPill tone="warning">已拦截</StatusPill>
                  ) : (
                    <StatusPill tone="danger">异常</StatusPill>
                  )}
                  {a.reason_code && <span>{reasonText(a.reason_code)}</span>}
                </div>
              </td>
              <td className="text-right whitespace-nowrap text-muted">{a.duration_ms} ms</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export type AuditFilter = { open: boolean; client: string; mode: string; abnormal: boolean };
export const initialFilter: AuditFilter = { open: false, client: '', mode: '', abnormal: false };

export function ExternalMcpAudit({
  data,
  version,
  filter,
  setFilter,
  clear,
}: {
  data: Overview;
  version: number;
  filter: AuditFilter;
  setFilter: (v: AuditFilter) => void;
  clear: () => void;
}) {
  const [retry, setRetry] = useState(0);
  const { open, mode, abnormal } = filter;
  const client = data.clients.some((c) => c.id === filter.client) ? filter.client : '';
  const params = new URLSearchParams({ limit: '30' });
  if (client) params.set('client_id', client);
  if (mode) params.set('mode', mode);
  if (abnormal) params.set('only_abnormal', 'true');
  const logs = usePagedResource<AuditItem>(
    open ? base + '/audit?' + params : null,
    version + retry,
  );
  const { total_calls, blocked_calls } = data.stats_24h;
  const filtered = !!(client || mode || abnormal);
  const refresh = () => setRetry((v) => v + 1);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section id="external-audit" className="min-w-0 border-t border-line pt-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <button
          type="button"
          aria-expanded={open}
          className="inline-flex cursor-pointer flex-wrap items-center gap-2 px-0.5 py-1 text-left text-sm font-semibold hover:text-brand"
          onClick={() => setFilter({ ...filter, open: !open })}
        >
          <Chevron size={15} />
          外部调用审计
          <span className="text-xs font-normal tabular-nums text-muted">
            近 24h 调用 {total_calls}
          </span>
          {blocked_calls > 0 && <StatusPill tone="warning">近 24h 拦截 {blocked_calls}</StatusPill>}
        </button>
        <span className="text-xs text-muted">仅记元数据与拦截原因，不存正文或凭证</span>
      </div>
      {open && (
        <>
          <div className="flex flex-wrap items-center gap-2.5 py-3">
            <Select
              aria-label="按客户端筛选"
              value={client}
              onValueChange={(v) => setFilter({ ...filter, client: v })}
            >
              <Select.Option value="">全部客户端</Select.Option>
              {data.clients.map((c) => (
                <Select.Option key={c.id} value={c.id}>
                  {c.name}
                </Select.Option>
              ))}
            </Select>
            <Select
              aria-label="按接入场景筛选"
              value={mode}
              onValueChange={(v) => setFilter({ ...filter, mode: v })}
            >
              <Select.Option value="">全部场景</Select.Option>
              <Select.Option value="desktop">桌面端直连</Select.Option>
              <Select.Option value="delegation">委派编码</Select.Option>
            </Select>
            <Switch checked={abnormal} onChange={(v) => setFilter({ ...filter, abnormal: v })}>
              仅看被拦截/异常
            </Switch>
            <div className="ml-auto flex gap-2">
              <Button compact variant="secondary" onClick={refresh}>
                <RefreshCw size={14} />
                刷新
              </Button>
              <Button compact variant="danger" onClick={clear}>
                <Trash2 size={14} />
                清空审计
              </Button>
            </div>
          </div>
          {logs.notice && <span role="status">{logs.notice}</span>}
          {logs.error && (
            <div className="flex flex-wrap items-center gap-2 [&_.error-box]:mb-0">
              <ErrorBox message="外部调用审计读取失败，请稍后重试。" />
              <Button
                compact
                variant="secondary"
                onClick={logs.data.length ? logs.loadMore : refresh}
              >
                重试读取审计
              </Button>
            </div>
          )}
          {logs.data.length ? (
            <>
              <AuditTable items={logs.data} />
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted">
                当前已加载 {logs.data.length} 条记录
                {logs.next && !logs.error && (
                  <Button
                    compact
                    variant="secondary"
                    disabled={logs.loading}
                    onClick={logs.loadMore}
                  >
                    {logs.loading ? '正在加载…' : '加载更多审计记录'}
                  </Button>
                )}
              </div>
            </>
          ) : logs.loading ? (
            <Loading />
          ) : (
            !logs.error && (
              <Empty title={filtered ? '当前筛选条件下无匹配记录' : '暂无外部调用审计记录'}>
                {filtered ? (
                  <button
                    type="button"
                    className="cursor-pointer text-brand"
                    onClick={() => setFilter({ ...initialFilter, open: true })}
                  >
                    清除筛选查看全部
                  </button>
                ) : (
                  '桌面端连入或协同编码发起查证后，调用明细将记录在此。'
                )}
              </Empty>
            )
          )}
        </>
      )}
    </section>
  );
}
