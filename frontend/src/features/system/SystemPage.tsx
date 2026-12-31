import { displayKind } from '../../shared/utils/labels';
import { PageTabs } from '../../shared/ui/PageTabs';
import { useApplicationActivity } from '../activity/ApplicationActivity';
import { ActivityRunsPage } from '../activity/ActivityRunsPage';
import { DownloadPolicyPanel } from './DownloadPolicyPanel';
import { FailedDeletionsCard } from './FailedDeletionsCard';
import { ExternalMcpPanel, externalSummary } from './ExternalMcpPanel';
import { base as externalBase, type Overview } from './externalMcpApi';
import { bridgeSummary, CodingBridgePanel } from './CodingBridgePanel';
import { bridgeUrl, type BridgeStatus } from '../research/codingBridgeApi';
import type { ReadinessRuntimes } from '../research/runtimeContract';
import { CircleCheck, CircleAlert, Clock, RefreshCw } from 'lucide-react';
import { ModelHealth } from './ModelHealth';
import { bytes, type Quota } from '../sources/assets';
import { useEffect, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading, PageTitle } from '../../shared/ui/components';

/** 与 /api/readiness 对齐：只展示服务端算出的事实，不在前端推导状态。 */
export type Readiness = {
  runtimes?: ReadinessRuntimes | null;
  compute_assets?: Partial<Quota> & {
    ok: boolean;
    exists?: boolean;
    writable?: boolean;
    pending_approval_count?: number;
    active_count?: number;
    detail?: string;
  };
  status: 'ready' | 'degraded' | 'blocked';
  checked_at: number;
  cached: boolean;
  layers: {
    process: { ok: boolean; detail: string };
    foundation: {
      ok: boolean;
      database: { ok: boolean; detail?: string };
      migration: { ok: boolean; current?: string | null; head?: string | null; detail?: string };
      receipts: { ok: boolean; detail?: string };
      directories: { ok: boolean; items: Record<string, boolean | string> };
    };
    execution: {
      detail?: string;
      ok: boolean;
      state: 'ready' | 'busy' | 'offline';
      worker_lease: boolean;
      active_runs: number;
      heartbeat_seconds: number | null;
      redis: Record<string, { ok: boolean; detail?: string }>;
    };
    backlog: {
      detail?: string;
      ok: boolean;
      queued_runs: number;
      due_dispatches: number;
      retrying_dispatches: number;
    };
  };
};

const directoryLabels: Record<string, string> = {
  workspace_path: '工作区',
  skills_path: '技能目录',
  mcp_path: 'MCP 目录',
};

const statusText: Record<Readiness['status'], string> = {
  ready: '运行就绪',
  degraded: '基础就绪，执行未就绪',
  blocked: '存在阻塞，需要处理',
};
const executionText: Record<Readiness['layers']['execution']['state'], string> = {
  ready: 'Worker 空闲，可接单',
  busy: 'Worker 正在执行任务',
  offline: 'Worker 未启动或已停止',
};

export type BackupRecord = {
  id: string;
  created_at: string | null;
  format: string;
  status: 'verified' | 'created' | 'incomplete';
  detail: string;
  operations: { id: string; kind: string; state: string; phase: string; database: string }[];
  restore: { checked: boolean; passed: boolean; failed_checks: string[]; database: string };
};
export type BackupRecords = {
  available: boolean;
  detail?: string;
  items: BackupRecord[];
  truncated: boolean;
};

const backupStatus: Record<BackupRecord['status'], string> = {
  verified: '已校验并有隔离恢复',
  created: '已创建，未通过校验',
  incomplete: '未完成',
};

type RowTone = 'ok' | 'idle' | 'error' | 'warning';

const toneText: Record<RowTone, string> = {
  ok: '正常',
  idle: '空闲',
  error: '未就绪',
  warning: '提醒',
};

function Row({
  label,
  ok,
  tone,
  stateLabel,
  detail,
}: {
  label: string;
  ok?: boolean;
  tone?: RowTone;
  stateLabel?: string;
  detail?: React.ReactNode;
}) {
  const resolved: RowTone = tone ?? (ok ? 'ok' : 'error');
  const Icon = resolved === 'idle' ? Clock : resolved === 'ok' ? CircleCheck : CircleAlert;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2.5 last:border-b-0">
      <span className="w-[126px] shrink-0 max-md:w-28 text-xs font-medium text-control">
        {label}
      </span>
      <StatusPill
        tone={
          resolved === 'ok'
            ? 'success'
            : resolved === 'idle'
              ? 'neutral'
              : resolved === 'warning'
                ? 'warning'
                : 'danger'
        }
      >
        <Icon className="mr-1" size={13} aria-hidden="true" />
        {stateLabel ?? toneText[resolved]}
      </StatusPill>
      {detail && (
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-xs text-muted max-md:basis-full">
          {detail}
        </span>
      )}
    </div>
  );
}

export function RuntimeRows({ value: r }: { value?: ReadinessRuntimes | null }) {
  if (!r)
    return (
      <Row
        label="多环境实验引擎"
        tone="idle"
        stateLabel="未上报"
        detail="暂无多环境运行信息，基础依赖不受影响。"
      />
    );
  const active = r.provisioner_enabled && !r.stale && r.provisioner_ok;
  const state = !r.provisioner_enabled
    ? '多环境执行器未启用'
    : r.stale
      ? '硬件探测信息已过期，请检查执行器并点击「重新检查」。'
      : !r.provisioner_ok
        ? '多环境执行器未就绪'
        : '已启用 · ' +
          r.ready_profile_ids.length +
          ' 个环境档位就绪 · 显卡任务运行 ' +
          r.active_gpu_jobs +
          ' / 排队 ' +
          r.queued_gpu_jobs;
  return (
    <>
      <Row
        label="多环境实验引擎"
        tone={active ? 'ok' : !r.provisioner_enabled ? 'idle' : r.stale ? 'warning' : 'error'}
        stateLabel={!r.provisioner_enabled ? '未启用' : r.stale ? '状态待刷新' : undefined}
        detail={state}
      />
      {active && (
        <Row
          label="本机显卡显存"
          tone={r.gpu_available ? (r.low_vram_warning ? 'warning' : 'ok') : 'idle'}
          stateLabel={!r.gpu_available ? '仅 CPU 档' : r.low_vram_warning ? '偏低提醒' : undefined}
          detail={
            !r.gpu_available ? (
              '未检测到可用显卡，仅 CPU 档可用。'
            ) : (
              <>
                {r.gpu_name || '显卡'} · 可用{' '}
                {bytes(r.free_vram_mib == null ? null : r.free_vram_mib * 1024 ** 2)} / 总计{' '}
                {bytes(r.total_vram_mib == null ? null : r.total_vram_mib * 1024 ** 2)}
                {r.tei_active && ' · 向量服务正在使用显卡'}
                {r.low_vram_warning && (
                  <span className="text-[#80551d]"> · 显存偏低，请减小实验批量。</span>
                )}
              </>
            )
          }
        />
      )}
    </>
  );
}

const tabs = [
  { id: 'health', title: '运行与模型健康' },
  { id: 'runs', title: '运行记录' },
  { id: 'integrations', title: '外部接入与策略' },
  { id: 'maintenance', title: '备份与恢复' },
] as const;

export function SystemPage() {
  const [params, setParams] = useSearchParams();
  const { hash } = useLocation();
  const anchor = ['#coding-bridge', '#external-mcp', '#download-policy'].includes(hash);
  const tab =
    tabs.find((item) => item.id === params.get('tab'))?.id ?? (anchor ? 'integrations' : 'health');
  const health = tab === 'health';
  const integrations = tab === 'integrations';
  const activity = useApplicationActivity();
  const failed =
    activity.data?.management.items.filter(
      (row) => row.kind === 'deletion' && row.status === 'failed',
    ).length ?? 0;
  const attention = activity.data?.counts.attention ?? 0;
  const [runsRefresh, refreshRuns] = useState(0);
  function select(id: (typeof tabs)[number]['id']) {
    const next = new URLSearchParams(params);
    next.set('tab', id);
    if (id !== 'runs') next.delete('view');
    if (id !== 'health') next.delete('deletion');
    setParams(next);
  }
  const [tick, setTick] = useState(0);
  const [refresh, recheck] = useState(0);
  // 外部接入概览不随基础依赖的 5 秒轮询刷新。
  const [externalVersion, refreshExternal] = useState(0);
  const external = useResource<Overview>(
    health || integrations ? externalBase + '/overview' : null,
    externalVersion,
  );
  const access = externalSummary(external);
  const coding = useResource<BridgeStatus>(health || integrations ? bridgeUrl : null, tick);
  const summary = bridgeSummary(coding.data, coding.error);
  const guide = useFeatureGuide('使用说明', {
    purpose:
      '查看数据库、Redis、后台队列与执行器心跳等运行健康状态与近期备份核验记录，管理本机编码连接器与工作台外部接入服务。在运行记录中查看需确认的任务。',
    steps: [
      '健康页每 5 秒检查基础依赖、队列、连接器与备份。接入页只轮询连接器，备份页只轮询备份。模型稳定性与外部接入服务只在打开页面、切换时间窗、重新检查、写操作或重试时更新。',
      '服务重启后中断的后台任务不会自动重跑，请前往「运行记录」按需手动恢复。',
    ],
  });
  const { data, loading, error } = useResource<Readiness>(health ? '/api/readiness' : null, tick);
  const volume = data?.compute_assets;
  const writable = volume?.ok && volume.exists !== false && volume.writable !== false;
  const backups = useResource<BackupRecords>(
    health || tab === 'maintenance' ? '/api/maintenance/backups' : null,
    tick,
  );
  useEffect(() => {
    if (tab === 'runs') return;
    // 页面隐藏时不探测；回到前台由下一次可见检查刷新。
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') setTick((value) => value + 1);
    }, 5000);
    return () => clearInterval(timer);
  }, [tab]);

  const layers = data?.layers;
  const foundationChecks = layers
    ? [
        layers.process.ok,
        layers.foundation.database.ok,
        layers.foundation.migration.ok,
        layers.foundation.receipts.ok,
        layers.foundation.directories.ok,
        ...(volume ? [writable] : []),
      ]
    : [];
  const statusTone =
    data?.status === 'ready' ? 'success' : data?.status === 'blocked' ? 'danger' : 'warning';
  const verifiedBackups = backups.data?.available
    ? backups.data.items.filter((item) => item.status === 'verified').length
    : null;
  const heartbeatTone: RowTone =
    layers?.execution.heartbeat_seconds != null
      ? 'ok'
      : layers?.execution.state === 'offline'
        ? 'error'
        : layers?.execution.active_runs === 0
          ? 'idle'
          : 'error';
  const badges = {
    health: failed > 0 && <StatusPill tone="danger">{failed}</StatusPill>,
    runs: attention > 0 && <StatusPill tone="warning">{attention}</StatusPill>,
    integrations: null,
    maintenance: verifiedBackups !== null && <StatusPill>{verifiedBackups}</StatusPill>,
  };
  return (
    <>
      <PageTitle title="系统与维护">
        <span className="contents max-md:[&_button]:min-h-9">{guide.trigger}</span>
        <Button
          variant="secondary"
          className="max-md:min-h-9"
          onClick={() => {
            if (tab === 'runs') {
              // 嵌入列表只保留此刷新入口，同时复位分页并更新计数。
              refreshRuns((v) => v + 1);
              activity.refresh();
              return;
            }
            setTick((v) => v + 1);
            if (health || integrations) {
              recheck((v) => v + 1);
              refreshExternal((v) => v + 1);
            }
          }}
        >
          <RefreshCw size={15} />
          重新检查
        </Button>
      </PageTitle>
      {guide.panel}
      <p className="mt-0 mb-4 text-xs text-muted">
        查看系统运行健康、运行记录、外部接入与下载策略，以及只读备份核验记录。
      </p>
      <PageTabs
        label="系统与维护"
        active={tab}
        select={select}
        tabs={tabs.map((item) => ({ ...item, badge: badges[item.id] }))}
      />
      {health && (
        <div className="grid grid-cols-1 gap-[18px] max-md:[&_.button]:min-h-9">
          <ErrorBox message={error} />
          {loading && !data && <Loading />}
          {data && layers && (
            <section
              className="card overflow-hidden rounded-xl border border-line bg-white tabular-nums"
              aria-label="总体状态"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-5 py-3.5 max-md:px-3.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <StatusPill tone={statusTone}>{statusText[data.status]}</StatusPill>
                  <h2
                    className="m-0 text-[13px] font-medium"
                    aria-label={'总体状态：' + statusText[data.status]}
                  >
                    {data.status === 'ready'
                      ? '全部基础服务与后台执行器在线'
                      : data.status === 'blocked'
                        ? '基础依赖存在异常，请先排查'
                        : '请检查执行器与队列'}
                  </h2>
                </div>
                <span className="text-xs text-muted">
                  检查时间 {new Date(data.checked_at * 1000).toLocaleString('zh-CN')}
                  {data.cached ? '（短缓存）' : ''}
                </span>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 [&>div]:min-w-0 [&>div]:border-line [&>div]:px-5 [&>div]:py-3.5 max-md:[&>div]:px-3.5 md:[&>div:not(:last-child)]:border-r max-md:[&>div:nth-child(odd)]:border-r max-md:[&>div:nth-child(-n+2)]:border-b [&_small]:text-xs [&_small]:text-muted">
                <div>
                  <span className="block text-[11px] text-muted">数据库版本</span>
                  <strong className="mt-1 block leading-tight font-mono text-xl text-ink">
                    {layers.foundation.migration.current ?? '未就绪'}
                  </strong>
                  <small>
                    {layers.foundation.migration.ok ? '与当前代码一致' : '请检查迁移状态'}
                  </small>
                </div>
                <div>
                  <span className="block text-[11px] text-muted">执行器状态</span>
                  <strong className="mt-1 block leading-tight text-sm font-semibold text-ink">
                    {layers.execution.state === 'ready'
                      ? '空闲可接单'
                      : layers.execution.state === 'busy'
                        ? `执行中 (${layers.execution.active_runs})`
                        : '离线'}
                  </strong>
                  <small>{layers.execution.worker_lease ? 'Worker 租约有效' : '无有效租约'}</small>
                </div>
                <div>
                  <span className="block text-[11px] text-muted">排队与积压</span>
                  <strong className="mt-1 block leading-tight text-xl text-ink">
                    {layers.backlog.queued_runs ?? '—'}{' '}
                    <small className="text-xs font-normal text-muted">个排队</small>
                  </strong>
                  <small>
                    {layers.backlog.due_dispatches ?? '—'} 待投递 ·{' '}
                    {layers.backlog.retrying_dispatches ?? '—'} 重试
                  </small>
                </div>
                <div>
                  <span className="block text-[11px] text-muted">已校验备份</span>
                  <strong className="mt-1 block leading-tight text-xl text-ink">
                    {verifiedBackups === null ? '—' : `${verifiedBackups} 份`}
                  </strong>
                  <small>
                    {verifiedBackups === null
                      ? '暂无可用记录'
                      : `共 ${backups.data?.items.length} 份记录`}
                  </small>
                </div>
              </div>
            </section>
          )}
          <FailedDeletionsCard />
          <ModelHealth refresh={refresh} />
          {data && layers && (
            <div className="grid gap-[18px] md:grid-cols-2">
              <section
                className="card min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4"
                aria-label="基础依赖"
              >
                <h2 className="m-0 mb-2 flex items-center justify-between text-base font-semibold">
                  基础依赖{' '}
                  <span className="text-xs text-control">
                    {foundationChecks.filter(Boolean).length} / {foundationChecks.length} 正常
                  </span>
                </h2>
                <Row label="API 进程" ok={layers.process.ok} detail="能响应请求即表示进程存活" />
                <Row
                  label="业务库"
                  ok={layers.foundation.database.ok}
                  detail={layers.foundation.database.detail || 'PostgreSQL 业务库可连接'}
                />
                <Row
                  label="数据库版本"
                  ok={layers.foundation.migration.ok}
                  detail={
                    layers.foundation.migration.ok
                      ? `当前 ${layers.foundation.migration.current}`
                      : (layers.foundation.migration.detail ??
                        `当前 ${layers.foundation.migration.current ?? '未知'} / 期望 ${layers.foundation.migration.head ?? '未知'}`)
                  }
                />
                <Row
                  label="回执库"
                  ok={layers.foundation.receipts.ok}
                  detail={layers.foundation.receipts.detail || '独立模型账本库可连接'}
                />
                <Row
                  label="工作目录"
                  ok={layers.foundation.directories.ok}
                  detail={Object.entries(layers.foundation.directories.items ?? {})
                    .filter(([key]) => key.endsWith('_path'))
                    .map(
                      ([key, value]) =>
                        `${directoryLabels[key] ?? key.replace(/_path$/, '')}: ${value || '未配置'}`,
                    )
                    .join('；')}
                />
                {volume && (
                  <Row
                    label="数据与模型卷"
                    ok={writable}
                    detail={
                      writable
                        ? `可读写 · 已用 ${bytes(volume.used_bytes)} / 预占 ${bytes(volume.reserved_bytes)} / 配额 ${bytes(volume.vault_quota_bytes)} · 待审批 ${volume.pending_approval_count ?? '—'} · 活跃下载（含排队/校验）${volume.active_count ?? '—'}`
                        : (volume.exists === false || volume.writable === false
                            ? '资产卷不可读写，请检查挂载权限'
                            : '状态探测失败') + (volume.detail ? ' · ' + volume.detail : '')
                    }
                  />
                )}
              </section>

              <section
                className="card min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4"
                aria-label="执行器与队列"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-base font-semibold">执行器与队列</h2>
                  <Link
                    className="button button-secondary button-compact max-md:min-h-9"
                    to="/system?tab=runs"
                  >
                    查看运行记录 ↗
                  </Link>
                </div>
                <Row
                  label="Worker 执行器"
                  ok={layers.execution.state === 'ready' || layers.execution.state === 'busy'}
                  detail={
                    layers.execution.detail ??
                    executionText[layers.execution.state] +
                      ' · ' +
                      layers.execution.active_runs +
                      ' 个在途任务'
                  }
                />
                <Row
                  label="Worker 租约"
                  ok={layers.execution.worker_lease}
                  detail="同一库只允许一个 Worker 实例"
                />

                <Row
                  label="最近心跳"
                  tone={heartbeatTone}
                  detail={
                    layers.execution.heartbeat_seconds == null
                      ? !layers.execution.state
                        ? '心跳不可用'
                        : layers.execution.state === 'offline'
                          ? 'Worker 未启动'
                          : '当前无在途任务（空闲正常）'
                      : `${layers.execution.heartbeat_seconds} 秒前`
                  }
                />
                {Object.entries(layers.execution.redis ?? {}).map(([name, item]) => (
                  <Row
                    key={name}
                    label={name === 'broker' ? 'Redis 队列（broker）' : 'Redis 事件（events）'}
                    ok={item.ok}
                    detail={
                      item.ok
                        ? name === 'broker'
                          ? 'Celery Broker (Redis) 已连接'
                          : 'SSE 事件桥 (Redis) 已连接'
                        : item.detail
                    }
                  />
                ))}
                <Row
                  label="排队与投递积压"
                  ok={
                    layers.backlog.ok &&
                    layers.backlog.due_dispatches === 0 &&
                    layers.backlog.retrying_dispatches === 0
                  }
                  detail={
                    layers.backlog.detail ?? (
                      <>
                        <span>{layers.backlog.queued_runs ?? '—'} 个</span>排队 ·{' '}
                        {layers.backlog.due_dispatches ?? '—'} 待投递 ·{' '}
                        {layers.backlog.retrying_dispatches ?? '—'} 重试
                      </>
                    )
                  }
                />
                <RuntimeRows value={data.runtimes} />
                <Row
                  label="本机编码连接器"
                  tone={summary.tone}
                  stateLabel={summary.stateLabel}
                  detail={
                    <>
                      {summary.detail}
                      {'action' in summary && (
                        <>
                          {' '}
                          ·{' '}
                          <Link className="text-brand" to="/system?tab=integrations#coding-bridge">
                            {summary.action}
                          </Link>
                        </>
                      )}
                    </>
                  }
                />
                <Row
                  label="工作台外部接入服务"
                  tone={access.tone}
                  stateLabel={access.label}
                  detail={
                    <>
                      {access.detail}
                      {access.action && (
                        <>
                          {' '}
                          ·{' '}
                          <Link className="text-brand" to="/system?tab=integrations#external-mcp">
                            {access.action}
                          </Link>
                        </>
                      )}
                    </>
                  }
                />
              </section>
            </div>
          )}
        </div>
      )}
      {tab === 'runs' && <ActivityRunsPage embedded refreshSignal={runsRefresh} />}
      {integrations && (
        <div className="grid grid-cols-1 gap-[18px] max-md:[&_.button]:min-h-9">
          <CodingBridgePanel
            data={coding.data}
            error={coding.error}
            refresh={() => setTick((v) => v + 1)}
          />

          <ExternalMcpPanel
            resource={external}
            version={externalVersion}
            refresh={() => refreshExternal((v) => v + 1)}
          />

          <DownloadPolicyPanel refreshSignal={refresh} />
        </div>
      )}
      {tab === 'maintenance' && (
        <section
          className="card min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4"
          aria-label="备份与恢复"
        >
          <h2 className="m-0 mb-2 text-base font-semibold">备份与恢复核验</h2>
          <ErrorBox message={backups.error} />
          {backups.loading && !backups.data && <Loading />}
          {backups.data && !backups.data.available && (
            <p className="m-0 text-sm text-muted">
              {backups.data.detail || '未检测到备份目录或备份记录'}。
            </p>
          )}
          {backups.data?.available && (
            <>
              {backups.data.items.length === 0 && (
                <p className="m-0 text-sm text-muted">尚无备份记录。</p>
              )}
              {backups.data.items.length > 0 && (
                <div className="scrollbar-subtle max-h-[260px] divide-y divide-line overflow-y-auto overscroll-contain pr-1 max-md:overscroll-auto [overflow-wrap:anywhere]">
                  {backups.data.items.map((record) => (
                    <div key={record.id} className="py-2.5 first:pt-1 last:pb-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-mono text-xs">{record.id}</span>
                        <span className="text-xs text-muted">
                          {record.created_at
                            ? new Date(record.created_at).toLocaleString('zh-CN')
                            : '时间未知'}
                        </span>
                        {record.format && (
                          <span className="text-xs text-muted">格式 {record.format}</span>
                        )}
                        <StatusPill
                          tone={
                            record.status === 'verified'
                              ? 'success'
                              : record.status === 'incomplete'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {backupStatus[record.status]}
                        </StatusPill>
                      </div>
                      <p className="mt-1 mb-0 text-xs text-muted">
                        {record.detail}
                        {record.restore.failed_checks.length > 0 &&
                          `；未通过：${record.restore.failed_checks.join('、')}`}
                      </p>
                      {record.operations.map((operation) => (
                        <p key={operation.id} className="m-0 text-xs text-muted">
                          操作 {displayKind(operation.kind,'运维操作')} · {displayKind(operation.state,'待核对')}
                          {operation.phase && operation.phase !== operation.state
                            ? ' · ' + displayKind(operation.phase,'处理中')
                            : ''}
                          {operation.database ? ` · ${operation.database}` : ''}
                        </p>
                      ))}
                    </div>
                  ))}
                </div>
              )}
              {backups.data.truncated && (
                <p className="mt-2 mb-0 text-xs text-muted">仅显示最近的记录。</p>
              )}
            </>
          )}
          <p className="mt-3 mb-0 border-t border-line pt-2.5 text-xs text-muted">
            创建与校验由本机命令执行（<code>./scripts/backup.ps1</code>、独立校验{' '}
            <code>./scripts/verify_backup.ps1</code>）； 网页只读展示结果，不控制
            Docker，也不覆盖正式库。
          </p>
        </section>
      )}
    </>
  );
}
