import { useLocation } from 'react-router-dom';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Plus, RefreshCw, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Switch } from '../../shared/ui/Switch';
import { Empty, ErrorBox } from '../../shared/ui/components';
import { commands, useMcpWrite, type Client, type Overview } from './externalMcpApi';
import { ExternalMcpAudit, initialFilter } from './ExternalMcpAudit';
import { CopyButton, ExternalMcpDialog, type Action } from './ExternalMcpDialog';

type Resource = { data: Overview | null; error: string; loading: boolean };
const countActive = (data: Overview) => data.clients.filter((c) => c.status === 'active').length;
function valid(data: Overview | null): data is Overview {
  return !!(
    data?.settings &&
    data.stats_24h &&
    Array.isArray(data.clients) &&
    typeof data.feature_enabled === 'boolean'
  );
}
export function externalSummary({ data, error }: Resource): {
  tone: 'error' | 'idle' | 'ok';
  label: string;
  detail: string;
  action?: string;
} {
  if (error || (data && !valid(data)))
    return { tone: 'error', label: '状态读取失败', detail: '请前往「外部接入与策略」重试' };
  if (!data) return { tone: 'idle', label: '检查中', detail: '正在获取接入状态…' };
  if (!data.feature_enabled)
    return {
      tone: 'idle',
      label: '未启用',
      detail: '部署总闸已关闭（桌面端暂不可连）；委派查证随本机连接器生效',
      action: '查看管理 ↓',
    };
  const stats =
    ' · 近 24h 调用 ' + data.stats_24h.total_calls + ' / 拦截 ' + data.stats_24h.blocked_calls;
  return data.settings.enabled
    ? {
        tone: 'ok',
        label: '已开启',
        detail:
          '启用中 ' + countActive(data) + ' 个客户端（共 ' + data.clients.length + '）' + stats,
        action: '管理客户端 ↓',
      }
    : {
        tone: 'idle',
        label: '已暂停',
        detail: '网页总闸已关闭 · 已签发 ' + data.clients.length + ' 个客户端' + stats,
        action: '开启服务 ↓',
      };
}

function Metric({
  title,
  value,
  unit,
  warn,
  children,
}: {
  title: string;
  value: number;
  unit: string;
  warn?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="text-[11.5px] text-muted">
      {title}
      <strong
        className={
          'mt-[3px] block text-xl leading-tight font-semibold ' +
          (warn ? 'text-[#b45309]' : 'text-ink')
        }
      >
        {value} <span className="text-xs font-normal text-muted">{unit}</span>
      </strong>
      <div className="mt-0.5">{children}</div>
    </div>
  );
}
function ClientRow({
  data,
  client: c,
  open,
  toggle,
  locked,
}: {
  data: Overview;
  client: Client;
  open: (a: Action) => void;
  toggle: () => void;
  locked: boolean;
}) {
  const { settings, feature_enabled: enabled } = data;
  const active = c.status === 'active';
  const status = !active
    ? '已暂停'
    : !enabled
      ? '部署未启用'
      : !settings.enabled
        ? '总闸已关'
        : '启用中';
  const caps = ['安全只读'];
  if (c.allow_draft_write) caps.push('待审草稿与笔记');
  if (c.allow_experiment_submit)
    caps.push(
      c.require_experiment_approval ? '提交评测（需网页先批）' : '提交评测（准入直入队列）',
    );
  const custom = c.read_rpm_override || c.write_rpm_override;
  const disabled = {
    disabled: locked || !enabled,
    'aria-describedby': !enabled ? 'mcp-issue-disabled-hint' : locked ? 'mcp-progress' : undefined,
  };
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2.5 border-b border-line px-0.5 py-[13px] last:border-b-0">
      <div className="grid min-w-0 flex-[1_1_280px] grid-cols-1 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">{c.name}</span>
          <StatusPill tone={status === '启用中' ? 'success' : 'neutral'}>{status}</StatusPill>
          <code className="text-[11.5px] text-muted">{c.token_prefix}…</code>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-xs text-control">
          <span>权限：{caps.join(' · ')}</span>
          <span className="text-muted">
            {custom
              ? '自定义限流 ' +
                (c.read_rpm_override ?? settings.default_read_rpm) +
                '/' +
                (c.write_rpm_override ?? settings.default_write_rpm) +
                ' 次/分'
              : '沿用全局限流'}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-xs tabular-nums text-muted">
          <span>
            最近调用 {c.last_used_at ? new Date(c.last_used_at).toLocaleString('zh-CN') : '—'}
          </span>
          <span>
            · 累计 {c.total_calls} 次{c.blocked_calls > 0 && '（拦截 ' + c.blocked_calls + '）'}
          </span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 max-md:w-full">
        <Button
          compact
          variant="secondary"
          {...disabled}
          onClick={() => open({ kind: 'edit', client: c })}
        >
          编辑权限
        </Button>
        <Button compact variant="secondary" {...disabled} onClick={toggle}>
          {active ? '暂停' : '恢复'}
        </Button>
        <Button
          compact
          variant="danger"
          disabled={locked}
          aria-describedby={locked ? 'mcp-progress' : undefined}
          onClick={() => open({ kind: 'revoke', client: c })}
        >
          撤销
        </Button>
      </div>
    </div>
  );
}
export function ExternalMcpPanel({
  resource,
  refresh,
  version,
}: {
  resource: Resource;
  refresh: () => void;
  version: number;
}) {
  const [action, open] = useState<Action>();
  const [filter, setFilter] = useState(initialFilter);
  const [notice, setNotice] = useState('');
  // 行内操作自身的 409 刷新要保留刚收到的提示，其他刷新清除旧提示。
  const ownRefresh = useRef(false);
  const write = useMcpWrite(() => {
    ownRefresh.current = true;
    refresh();
  });
  const { clearError } = write;
  useEffect(() => {
    if (!ownRefresh.current) clearError();
    ownRefresh.current = false;
  }, [version, clearError]);
  const { loading, data, error } = resource;
  const failed = !!error || (!!data && !valid(data));
  const location = useLocation();
  const ready = !failed && valid(data);
  const locked = write.busy || loading;
  const enabled = data?.feature_enabled;
  const live = enabled && data?.settings?.enabled;
  const atLimit = (data?.clients?.length ?? 0) >= 20;
  const blocked = data?.stats_24h?.blocked_calls ?? 0;
  const issue = () => open({ kind: 'issue' });
  useEffect(() => {
    if (location.hash === '#external-mcp')
      document.getElementById('external-mcp')?.scrollIntoView?.();
  }, [location.hash, ready]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(timer);
  }, [notice]);
  async function toggle(c: Client) {
    const active = c.status === 'active';
    if (
      await write.run(
        commands.update(c.id, {
          expected_revision: c.revision,
          status: active ? 'paused' : 'active',
        }),
      )
    )
      setNotice((active ? '已暂停' : '已恢复') + '「' + c.name + '」');
  }
  return (
    <section
      id="external-mcp"
      aria-label="工作台外部接入服务"
      className="card grid min-w-0 scroll-mt-3 grid-cols-1 gap-3.5 rounded-xl border border-line bg-white p-5 text-[13px] [overflow-wrap:anywhere] max-md:p-4 max-md:[&_button]:min-h-9 [&_.empty]:my-0 [&_.empty]:py-[26px]"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_320px]">
          <h2 className="m-0 text-base font-semibold">工作台外部接入服务</h2>
          <p className="m-0 mt-1 text-xs text-muted">
            供电脑上的 Antigravity 桌面端、Codex 桌面端、dot 等外部工具<strong>主动连入</strong>
            工作台查资料、提待审草稿或送评实验；与上方「本机编码连接器（工作台委派本机写代码）」互补，委派期间的自主查证自动生效，无需在此签发凭证。
          </p>
        </div>
        {ready && (
          <div className="flex flex-wrap gap-2">
            <Button
              compact
              variant="secondary"
              disabled={locked}
              aria-describedby={locked ? 'mcp-progress' : undefined}
              onClick={() => open({ kind: 'settings' })}
            >
              <SlidersHorizontal size={14} />
              限流与审计保留
            </Button>
            <Button
              compact
              disabled={locked || !enabled || atLimit}
              aria-describedby={
                !enabled || atLimit
                  ? 'mcp-issue-disabled-hint'
                  : locked
                    ? 'mcp-progress'
                    : undefined
              }
              onClick={issue}
            >
              <Plus size={14} />
              签发客户端凭证
            </Button>
          </div>
        )}
      </header>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2 [&_.error-box]:mb-0">
          <ErrorBox message="外部接入服务状态读取失败，请检查连接后重试。" />
          <Button compact variant="secondary" onClick={refresh}>
            <RefreshCw size={14} />
            重试
          </Button>
        </div>
      ) : !ready ? (
        <div
          role="status"
          className="flex h-[116px] items-center rounded-[10px] bg-canvas p-4 text-muted"
        >
          正在读取外部接入服务状态与客户端清单…
        </div>
      ) : (
        <>
          <ErrorBox message={write.error} />
          {locked && (
            <span id="mcp-progress" role="status">
              {write.busy ? '正在提交…' : '正在更新接入状态…'}
            </span>
          )}
          {!enabled && (
            <div
              id="mcp-env-off-hint"
              className="grid gap-1.5 rounded-[10px] border border-[#fde68a] bg-[#fef3c7] px-3.5 py-[11px] text-[12.5px] text-[#80551d]"
            >
              <strong>当前部署未启用桌面端外部接入（EXTERNAL_MCP_ENABLED=false）</strong>
              <span>
                如需允许桌面端主动连入，请在部署环境文件 .env 中开启{' '}
                <code>EXTERNAL_MCP_ENABLED=true</code>{' '}
                并重启服务。原有知识库、研发工作台及委派编码的内部查证与审计不受影响。
              </span>
            </div>
          )}
          <div className="grid min-w-0 grid-cols-2 gap-3 rounded-[10px] border border-line bg-canvas p-3 tabular-nums md:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,0.7fr))] md:px-4 md:py-3.5">
            <div className="grid min-w-0 grid-cols-1 gap-1.5 text-[11.5px] text-muted max-md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                桌面端服务总闸与接入端点
                <Switch
                  checked={!!live}
                  disabled={!enabled || locked}
                  aria-describedby={
                    !enabled ? 'mcp-env-off-hint' : locked ? 'mcp-progress' : undefined
                  }
                  onChange={async (v) => {
                    if (
                      await write.run(
                        commands.settings({
                          enabled: v,
                          expected_revision: data.settings.revision,
                        }),
                      )
                    )
                      setNotice(v ? '已开启工作台外部接入服务' : '已关闭工作台外部接入服务总闸');
                  }}
                >
                  {!enabled ? '部署未启用' : live ? '已开启' : '已关闭'}
                </Switch>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <code className="min-w-0 flex-[1_1_220px] overflow-x-auto whitespace-nowrap rounded-lg border border-line bg-white px-2.5 py-[7px] text-xs text-ink select-all">
                  {data.endpoint_url}
                </code>
                <CopyButton
                  text={data.endpoint_url}
                  disabled={!enabled}
                  description={!enabled ? 'mcp-env-off-hint' : undefined}
                >
                  复制地址
                </CopyButton>
              </div>
              默认限流：读 {data.settings.default_read_rpm} 次/分 · 写{' '}
              {data.settings.default_write_rpm} 次/分 · 审计保留{' '}
              {data.settings.audit_retention_days} 天 / {data.settings.audit_max_entries} 条
            </div>
            <Metric title="近 24 小时调用" value={data.stats_24h.total_calls} unit="次">
              含桌面端与委派查证
            </Metric>
            <Metric title="近 24 小时拦截/异常" value={blocked} unit="次" warn={blocked > 0}>
              {blocked > 0 ? (
                <button
                  type="button"
                  className="cursor-pointer text-brand"
                  onClick={() => {
                    setFilter({ ...filter, open: true, abnormal: true });
                    requestAnimationFrame(() =>
                      document
                        .getElementById('external-audit')
                        ?.scrollIntoView?.({ block: 'nearest' }),
                    );
                  }}
                >
                  立即筛查异常 ↓
                </button>
              ) : (
                '无拦截或异常'
              )}
            </Metric>
            <Metric title="客户端配额" value={data.clients.length} unit="/ 20">
              {live ? '当前启用 ' + countActive(data) + ' 个' : '桌面端暂不可连'}
            </Metric>
          </div>
          {!enabled ? (
            <span id="mcp-issue-disabled-hint" className="text-xs text-muted">
              部署总闸关闭期间不可签发新客户端凭证，也不启用地址复制；下方遗留客户端仅支持查看与撤销清理。
            </span>
          ) : atLimit ? (
            <div
              id="mcp-issue-disabled-hint"
              className="rounded-[10px] border border-[#fde68a] bg-[#fef3c7] p-3 text-[#80551d]"
            >
              已达 20 个未撤销客户端上限，无法继续签发；请先撤销不再使用的客户端后再新建。
            </div>
          ) : (
            !live && (
              <div className="rounded-[10px] border border-line bg-canvas px-3.5 py-[11px] text-[12.5px] text-control">
                桌面端接入总闸当前已关闭，所有客户端的新请求均会被拒绝（已签发客户端清单与正在排队的实验不受影响）。重新打开开关即可即时恢复。
              </div>
            )
          )}
          <div className="grid min-w-0 grid-cols-1 gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-[13.5px] tabular-nums">
                已签发接入客户端（{data.clients.length} / 20）
              </strong>
              <span className="inline-flex items-center gap-1 text-xs text-muted">
                <ShieldCheck size={14} className="shrink-0" />
                所有客户端强制受防作弊隔离墙保护，绝不可读已锁定裁判与隐藏集
              </span>
            </div>
            {data.clients.length ? (
              <div className="max-h-[420px] min-w-0 overflow-y-auto overscroll-contain border-t border-line">
                {data.clients.map((c) => (
                  <ClientRow
                    key={c.id}
                    client={c}
                    data={data}
                    open={open}
                    toggle={() => void toggle(c)}
                    locked={locked}
                  />
                ))}
              </div>
            ) : (
              <Empty title="尚未签发外部接入客户端">
                为 Antigravity 桌面端、Codex 桌面端或 dot 生成独立凭证，默认仅开放安全只读查询。
                {enabled && (
                  <Button
                    className="mx-auto mt-2 flex"
                    compact
                    variant="secondary"
                    disabled={locked}
                    aria-describedby={locked ? 'mcp-progress' : undefined}
                    onClick={issue}
                  >
                    <Plus size={14} />
                    签发第一个客户端
                  </Button>
                )}
              </Empty>
            )}
          </div>
          <ExternalMcpAudit
            data={data}
            filter={filter}
            setFilter={setFilter}
            version={version}
            clear={() => open({ kind: 'clear' })}
          />
        </>
      )}
      {notice && (
        <span
          role="status"
          className="fixed right-5 bottom-5 z-50 max-w-[90vw] rounded-[10px] bg-ink px-3.5 py-2.5 text-[12.5px] text-white shadow-lg"
        >
          {notice}
        </span>
      )}
      {action && valid(data) && (
        <ExternalMcpDialog
          action={action}
          data={data}
          loading={loading}
          failed={failed}
          refresh={refresh}
          close={(message) => {
            open(undefined);
            if (message) setNotice(message);
            if (message && action.kind === 'revoke' && filter.client === action.client.id)
              setFilter({ ...filter, client: '' });
          }}
        />
      )}
    </section>
  );
}
