import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, Lock, ShieldCheck, ArrowLeftRight, RefreshCw } from 'lucide-react';
import { useResource } from '../../shared/api/api';
import { Switch } from '../../shared/ui/Switch';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';

type Fallback = { fallback_configured: boolean; fallback_model: string | null };
type Settings = Fallback & { auth_enabled: boolean; rate_limit_enabled: boolean };
type Metrics = {
  total_requests: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  avg_first_token_ms: number | null;
  p95_first_token_ms: number | null;
  avg_duration_ms: number | null;
  p95_duration_ms: number | null;
};
type Channel = { channel: 'primary' | 'fallback'; model: string };
type Failure = Channel & {
  id: string;
  created_at: string;
  purpose: string;
  attempt: number;
  error_category: string;
  error_summary: string;
};
type Health = Metrics &
  Fallback & {
    window: '24h' | '7d';
    generated_at: string;
    success_rate: number | null;
    retry_attempts: number;
    fallback_switches: number;
    channels: (Channel & Metrics & { provider: string })[];
    recent_failures: Failure[];
  };

const ms = (v: number | null) =>
  v == null ? '—' : v >= 1000 ? (v / 1000).toFixed(2) + ' s' : Math.round(v) + ' ms';
const pct = (v: number | null) => (v == null ? '—' : (v * 100).toFixed(1) + '%');
const categories: Record<string, string> = {
  rate_limit: '上游请求受限',
  upstream_5xx: '上游服务异常',
  connection: '上游连接异常',
  timeout: '上游响应超时',
  stream_interrupted: '响应流中断',
  client_error: '上游拒绝请求',
  unknown: '模型请求失败',
};
const purposes: Record<string, string> = {
  agent: '对话',
  research: '研发子任务',
  summary: '摘要压缩',
  review: '后台复盘',
  canary: '探活',
};
const severe = (f: Failure) =>
  !['rate_limit', 'upstream_5xx', 'connection'].includes(f.error_category);

function Indicators({ data: d }: { data: Health }) {
  const stats = [
    [
      '请求量与成功率',
      pct(d.success_rate),
      `共 ${d.total_requests} 次 · 成功 ${d.succeeded} / 失败 ${d.failed} / 取消 ${d.cancelled}`,
    ],
    ['首字响应时间（平均）', ms(d.avg_first_token_ms), 'P95 分位：' + ms(d.p95_first_token_ms)],
    ['单次总耗时（平均）', ms(d.avg_duration_ms), 'P95 分位：' + ms(d.p95_duration_ms)],
    [
      '自动重试 / 备用切换',
      d.retry_attempts + ' / ' + d.fallback_switches + ' 次',
      d.fallback_configured ? '每次外发均已计入根任务预算' : '当前未配置备用模型',
    ],
  ];
  return (
    <div className="min-w-0">
      <div className="grid grid-cols-2 gap-3">
        {stats.map(([title, value, detail], i) => (
          <div key={title} className="border-t border-line px-0.5 pt-3 pb-1 text-xs text-muted">
            {title}{' '}
            {i === 0 && d.success_rate != null && d.success_rate < 0.96 && (
              <StatusPill tone="warning">波动</StatusPill>
            )}
            <strong className="mt-1.5 mb-1 block text-2xl leading-tight font-semibold tracking-tight text-ink">
              {value}
            </strong>
            {detail}
          </div>
        ))}
      </div>
      {d.channels.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-line p-5 text-center text-muted">
          近 {d.window === '7d' ? '7 天' : '24 小时'} 尚无模型调用记录。
          <Link to="/" className="text-brand">
            前往发起对话
          </Link>{' '}
          →
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[430px] text-left text-xs [&_th]:bg-canvas [&_th]:font-medium [&_th]:text-muted [&_td]:border-b [&_td]:border-line [&_td]:px-2 [&_td]:py-2.5 [&_th]:p-2 [&_small]:block [&_small]:text-[11px] [&_small]:text-muted">
            <thead>
              <tr>
                <th className="min-w-[100px]">渠道与模型</th>
                <th className="text-right whitespace-nowrap">成功率 / 次数</th>
                <th className="text-right whitespace-nowrap">首字（平均/P95）</th>
                <th className="text-right whitespace-nowrap">耗时（平均/P95）</th>
              </tr>
            </thead>
            <tbody>
              {d.channels.map((ch) => {
                const rate = ch.total_requests ? ch.succeeded / ch.total_requests : null;
                return (
                  <tr key={ch.channel + ch.provider + ch.model}>
                    <td>
                      {ch.channel === 'primary' ? '主渠道' : '备用'}
                      <small className="font-mono">{ch.model}</small>
                    </td>
                    <td className="text-right whitespace-nowrap">
                      <span className="flex items-center justify-end whitespace-nowrap">
                        <span className="mr-1 inline-block h-[5px] w-12 overflow-hidden rounded-full bg-line align-middle">
                          <span
                            className={
                              'block h-full ' +
                              (rate != null && rate < 0.9
                                ? 'bg-danger'
                                : rate != null && rate < 0.96
                                  ? 'bg-[#b45309]'
                                  : 'bg-brand')
                            }
                            style={{ width: (rate ?? 0) * 100 + '%' }}
                          />
                        </span>
                        {pct(rate)}
                      </span>
                      <small>{ch.total_requests} 次</small>
                    </td>
                    <td className="text-right whitespace-nowrap">
                      {ms(ch.avg_first_token_ms)}
                      <small>P95 {ms(ch.p95_first_token_ms)}</small>
                    </td>
                    <td className="text-right whitespace-nowrap">
                      {ms(ch.avg_duration_ms)}
                      <small>P95 {ms(ch.p95_duration_ms)}</small>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
export function ModelHealth({ refresh }: { refresh: number }) {
  const [period, select] = useState('24h');
  const [only, filter] = useState(false);
  const [attempt, retry] = useState(0);
  const settings = useResource<Settings>('/api/settings', refresh);
  const s = settings.data;
  const { data, error, loading } = useResource<Health>(
    '/api/system/model-health?window=' + period,
    refresh + '-' + attempt,
  );
  const failures = data?.recent_failures ?? [];
  const shown = only ? failures.filter(severe) : failures;
  return (
    <section
      aria-label="访问保护与模型服务稳定性"
      className="card min-w-0 rounded-xl border border-line bg-white p-5 text-[13px] leading-normal tabular-nums [overflow-wrap:anywhere] max-md:p-3.5"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 flex items-center gap-2 text-base font-semibold">
            <Activity size={18} className="text-brand" />
            访问保护与模型服务稳定性
          </h2>
          <p className="mt-1 mb-0 text-xs text-muted">
            P95 表示 95% 请求快于该耗时。重试与切备均计入根预算，指标不随 5 秒轮询刷新。
          </p>
        </div>
        <div className="flex rounded-lg border border-line bg-canvas p-0.5">
          {['24h', '7d'].map((k) => (
            <button
              type="button"
              key={k}
              aria-pressed={k === period}
              onClick={() => select(k)}
              className="rounded-md px-3 py-1.5 text-xs text-control aria-pressed:bg-white aria-pressed:font-medium aria-pressed:text-brand aria-pressed:shadow-sm"
            >
              {k === '24h' ? '近 24 小时' : '近 7 天'}
            </button>
          ))}
        </div>
      </div>
      <ErrorBox message={settings.error} />
      {s && (
        <div className="mb-4 flex flex-wrap gap-x-6 gap-y-2 rounded-[10px] border border-line bg-canvas px-3.5 py-2.5 text-xs text-control [&>span]:flex [&>span]:items-center [&>span]:gap-1.5 [&_svg]:shrink-0">
          <span>
            <Lock size={14} />
            访问保护：{s.auth_enabled ? '已开启（管理员登录）' : '未开启（仅本机免登）'}
          </span>
          <span>
            <ShieldCheck size={14} />
            请求限流（独立开关）：{s.rate_limit_enabled ? '已开启' : '已关闭'}
          </span>
          <span>
            <ArrowLeftRight size={14} />
            备用模型：
            {s.fallback_configured && s.fallback_model
              ? s.fallback_model
              : '未配置（仅主渠道重试）'}
          </span>
        </div>
      )}
      {error ? (
        <div>
          <ErrorBox message={'模型稳定性指标读取失败 · ' + error} />
          <Button variant="secondary" onClick={() => retry((v) => v + 1)}>
            <RefreshCw size={14} />
            重试
          </Button>
        </div>
      ) : loading ? (
        <div
          role="status"
          aria-label="正在加载模型统计"
          className="grid h-52 animate-pulse grid-cols-2 gap-4"
        >
          <div className="rounded-lg bg-canvas" />
          <div className="rounded-lg bg-canvas" />
        </div>
      ) : (
        data && (
          <div className="grid items-start gap-5 md:grid-cols-[minmax(0,1.32fr)_minmax(0,.98fr)]">
            <Indicators data={data} />
            <div className="min-w-0 border-line max-md:border-t max-md:pt-4 md:border-l md:pl-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>
                  近期失败记录 ({only ? shown.length + '/' : ''}
                  {failures.length})
                </strong>
                {failures.length > 0 && (
                  <Switch checked={only} onChange={filter}>
                    仅看严重失败
                  </Switch>
                )}
              </div>
              <div className="scrollbar-subtle mt-2.5 max-h-[260px] overflow-y-auto overscroll-contain border-t border-line max-md:overscroll-auto">
                {shown.map((f) => (
                  <div key={f.id} className="border-b border-line px-1 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill tone={severe(f) ? 'danger' : 'warning'}>
                        {categories[f.error_category] ?? categories.unknown}
                      </StatusPill>
                      {f.error_summary !== categories[f.error_category] && (
                        <span>{f.error_summary}</span>
                      )}
                    </div>
                    <div className="mt-1 text-muted">
                      {f.channel === 'fallback' ? '备用渠道' : '主渠道'} {f.model} ·{' '}
                      {purposes[f.purpose] ?? f.purpose} · 第 {f.attempt} 次{' '}
                      <time>{new Date(f.created_at).toLocaleString('zh-CN')}</time>
                    </div>
                  </div>
                ))}
                {!shown.length && (
                  <p className="text-xs text-muted">
                    {failures.length ? (
                      <>
                        当前筛选下无严重失败。
                        <button type="button" className="text-brand" onClick={() => filter(false)}>
                          查看全部
                        </button>
                      </>
                    ) : (
                      '该时间窗内无失败记录。'
                    )}
                  </p>
                )}
              </div>
            </div>
          </div>
        )
      )}
    </section>
  );
}
