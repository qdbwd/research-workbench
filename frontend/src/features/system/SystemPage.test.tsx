import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApplicationActivity } from '../activity/ApplicationActivity';
import { SystemPage } from './SystemPage';

const overviewPath = '/api/external-mcp/overview';
const overview = {
  feature_enabled: false,
  clients: [],
  endpoint_url: '/api/workbench-mcp',
  settings: {
    enabled: false,
    default_read_rpm: 60,
    default_write_rpm: 15,
    audit_retention_days: 30,
    audit_max_entries: 500,
    revision: 1,
    updated_at: '',
  },
  stats_24h: { total_calls: 0, blocked_calls: 0, active_clients: 0 },
};
const disabledBridge = {
  feature_enabled: false,
  configured: false,
  bridge: null,
  active_delegations: [],
  active_acp_count: 0,
};

it.each([true, false, undefined, 'true'])(
  'ACP 仅在宿主机明确上报 true 时只读展示自动放行（%s）',
  async (flag) => {
    const bridge = {
      label: '离线主机',
      online: true,
      status: 'online',
      default_agent: 'antigravity',
      max_concurrent_acp: 1,
      default_timeout_seconds: 900,
      max_auto_clarify_rounds: 10,
      capabilities: { auto_approve: flag },
    };
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === overviewPath) return Response.json(overview);
      if (url === '/api/coding-bridge')
        return Response.json({
          ...disabledBridge,
          feature_enabled: true,
          configured: true,
          bridge,
        });
      if (url.includes('settings')) return Response.json(settings);
      if (url.includes('model-health')) return Response.json(empty);
      return Response.json(url.includes('readiness') ? payload : backups);
    });
    render(
      <MemoryRouter initialEntries={['/system?tab=integrations']}>
        <SystemPage />
      </MemoryRouter>,
    );
    const guard = (await screen.findByText('运行与并发护栏')).nextElementSibling!;
    expect(guard).toHaveTextContent('16 GB 单机默认 1');
    if (flag === true) expect(guard).toHaveTextContent(/· 权限模式：宿主机自动放行$/);
    else expect(guard).not.toHaveTextContent('宿主机自动放行');
    expect(guard.childElementCount).toBe(0);
  },
);

it('keeps unavailable backups explicit', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url === overviewPath
        ? overview
        : url === '/api/coding-bridge'
          ? disabledBridge
          : url.includes('settings')
            ? settings
            : url.includes('model-health')
              ? empty
              : url.includes('readiness')
                ? payload
                : { available: false, detail: '备份目录不可用' },
    ),
  );
  render(
    <MemoryRouter initialEntries={['/system?tab=maintenance']}>
      <SystemPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/备份目录不可用/)).toBeVisible();
});
const empty = {
  total_requests: 0,
  channels: [],
  recent_failures: [],
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  retry_attempts: 0,
  fallback_switches: 0,
};
const settings = { auth_enabled: false, rate_limit_enabled: true, fallback_configured: false };
const payload = {
  status: 'degraded',
  checked_at: 1792861126,
  cached: false,
  layers: {
    process: { ok: true, detail: 'API 进程可响应' },
    foundation: {
      ok: true,
      database: { ok: true },
      migration: { ok: false, current: null, head: '0044', detail: '迁移版本表缺失' },
      receipts: { ok: true },
      directories: {
        ok: true,
        items: {
          workspace_path: '/workspace',
          skills_path: '/workspace/skills',
          mcp_path: '/workspace/mcp',
        },
      },
    },
    execution: {
      ok: true,
      state: 'offline',
      worker_lease: false,
      active_runs: 0,
      heartbeat_seconds: null,
      redis: { broker: { ok: true }, runtime: { ok: true } },
    },
    backlog: { ok: true, queued_runs: 2, due_dispatches: 0, retrying_dispatches: 0 },
  },
};

const backups = {
  available: true,
  items: [
    {
      id: 'b1',
      created_at: '2026-10-24T00:00:00Z',
      format: '3',
      status: 'verified',
      detail: '已发布清单并通过隔离恢复校验',
      operations: [
        { id: 'op1', kind: 'backup', state: 'complete', phase: 'complete', database: '' },
      ],
      restore: { checked: true, passed: true, failed_checks: [], database: 'restore_b1' },
    },
    {
      id: 'b2',
      created_at: null,
      format: '',
      status: 'incomplete',
      detail: '没有成功清单：创建失败或中断，目录保留供诊断',
      operations: [],
      restore: { checked: false, passed: false, failed_checks: [], database: '' },
    },
  ],
  truncated: false,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shows layered readiness, refreshes on a bounded interval and lists backup records read-only', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn()
    .mockImplementation(async (url: string) =>
      Response.json(
        url === overviewPath
          ? overview
          : url === '/api/coding-bridge'
            ? disabledBridge
            : url.includes('model-health')
              ? empty
              : url.includes('settings')
                ? settings
                : String(url).includes('/api/readiness')
                  ? payload
                  : backups,
      ),
    );
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter>
      <SystemPage />
    </MemoryRouter>,
  );
  await act(async () => {});

  expect(
    screen.getByRole('heading', { name: /总体状态：基础就绪，执行未就绪/ }),
  ).toBeInTheDocument();
  expect(screen.getByText(/迁移版本表缺失/)).toBeInTheDocument();
  expect(screen.getByText(/Worker 未启动或已停止/)).toBeInTheDocument();
  expect(screen.getByText('2 个')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '长期记忆' })).not.toBeInTheDocument();
  const calls = (path: string) => fetcher.mock.calls.filter(([url]) => url.includes(path)).length;
  expect(screen.queryByLabelText('后台清理异常')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(calls(overviewPath)).toBe(1);
  expect(calls('/api/coding-bridge')).toBe(1);
  expect(
    fetcher.mock.calls.filter(([url]) => url !== '/api/coding-bridge' && url !== overviewPath),
  ).toHaveLength(4);
  expect(calls('model-health?window=24h')).toBe(1);
  expect(screen.getByText(/未开启（仅本机免登）/)).toBeVisible();
  expect(screen.getByText(/请求限流.*已开启/)).toBeVisible();
  expect(screen.getByText('前往发起对话')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /使用说明/ }));
  expect(screen.getByText(/不会自动重跑/)).toBeVisible();
  for (const name of ['工作目录', 'Worker 租约', 'Redis 队列（broker）', 'Redis 事件（events）'])
    expect(screen.getByText(name).parentElement?.querySelector('svg')).toBeTruthy();

  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher).toHaveBeenCalledTimes(9);
  expect(calls(overviewPath)).toBe(1);
  expect(calls('/api/external-mcp/audit')).toBe(0);
  expect(calls('/api/coding-bridge')).toBe(2);
  expect(
    fetcher.mock.calls.filter(([url]) => url !== '/api/coding-bridge' && url !== overviewPath),
  ).toHaveLength(6);
  for (const path of ['readiness', 'maintenance/backups']) expect(calls(path)).toBe(2);
  expect(calls('model-health')).toBe(1);
  for (const name of ['近 7 天', '重新检查']) {
    fireEvent.click(screen.getByRole('button', { name }));
    await act(async () => {});
  }
  expect(calls(overviewPath)).toBe(2);
  expect(calls('model-health?window=7d')).toBe(2);
  fireEvent.click(screen.getByRole('tab', { name: /备份与恢复/ }));
  expect(screen.getByText('已校验并有隔离恢复')).toBeInTheDocument();
  expect(screen.getByText('b1')).toBeInTheDocument();
  expect(screen.getByText('未完成')).toBeInTheDocument();
  expect(screen.getByText('未完成')).toHaveClass('text-[#a03e36]');
  await act(async () => {});
});

it('displays idle heartbeat neutrally instead of error when worker is ready with no active runs', async () => {
  const readyPayload = {
    ...payload,
    status: 'ready',
    layers: {
      ...payload.layers,
      foundation: {
        ...payload.layers.foundation,
        migration: { ok: true, current: '0065', head: '0065' },
      },
      execution: {
        ...payload.layers.execution,
        state: 'ready',
        worker_lease: true,
        active_runs: 0,
        heartbeat_seconds: null,
      },
    },
  };
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(async (url: string) =>
        Response.json(
          url === overviewPath
            ? overview
            : url === '/api/coding-bridge'
              ? disabledBridge
              : url.includes('model-health')
                ? empty
                : url.includes('settings')
                  ? settings
                  : String(url).includes('/api/readiness')
                    ? readyPayload
                    : backups,
        ),
      ),
  );
  render(
    <MemoryRouter>
      <SystemPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText('当前无在途任务（空闲正常）')).toBeInTheDocument();
  expect(screen.getByText('空闲')).toBeInTheDocument();
  expect(screen.queryByText('未就绪')).not.toBeInTheDocument();
});
it('P1-2 retries a failed aggregate, filters 20 records and keeps backup failures visible', async () => {
  let healthCalls = 0;
  const categories = [
    'timeout',
    'stream_interrupted',
    'client_error',
    'unknown',
    'connection',
    'rate_limit',
    'upstream_5xx',
  ];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === overviewPath) return Response.json(overview);
    if (url === '/api/coding-bridge') return Response.json(disabledBridge);
    if (url.includes('settings')) return Response.json(settings);
    if (url.includes('readiness')) return Response.json(payload);
    if (url.includes('backups'))
      return Response.json({
        ...backups,
        items: [{ ...backups.items[0], restore: { failed_checks: ['checksum'] } }],
      });
    if (url.includes('model-health')) {
      healthCalls++;
      if (healthCalls === 1) {
        return Response.json({ detail: '不可用' }, { status: 503 });
      }
      return Response.json({
        ...empty,
        recent_failures: Array.from({ length: 20 }, (_, id) => ({
          id,
          model: 'x'.repeat(200),
          error_summary: '失败项目' + id,
          error_category: categories[id % 7],
        })),
      });
    }
    throw new Error('未识别的系统请求 ' + url);
  });
  render(
    <MemoryRouter>
      <SystemPage />
    </MemoryRouter>,
  );
  const health = within(await screen.findByRole('region', { name: '访问保护与模型服务稳定性' }));
  await act(async () => {});
  expect(healthCalls).toBe(1);
  expect(health.queryAllByText(/^失败项目/)).toHaveLength(0);
  expect(health.getByText(/模型稳定性指标读取失败/)).toBeVisible();
  fireEvent.click(health.getByRole('button', { name: '重试' }));
  expect(await health.findAllByText(/^失败项目/)).toHaveLength(20);
  expect(healthCalls).toBe(2);
  fireEvent.click(screen.getByRole('switch', { name: '仅看严重失败' }));
  expect(screen.getAllByText(/^失败项目/)).toHaveLength(12);
  fireEvent.click(screen.getByRole('tab', { name: /备份与恢复/ }));
  expect(screen.getByText(/checksum/)).toBeVisible();
});

function Address() {
  const { search, hash } = useLocation();
  return <output>{search + hash}</output>;
}
it('运行记录切视图保留 tab，手动刷新列表且不探测系统', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async (url: string) =>
    Response.json(url.includes('/activity/runs') ? { items: [] } : backups),
  );
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter initialEntries={['/system?tab=runs&keep=yes#external-mcp']}>
      <SystemPage />
      <Address />
    </MemoryRouter>,
  );
  expect(screen.getByRole('tab', { name: /运行记录/, selected: true })).toBeVisible();
  expect(screen.queryByRole('button', { name: '刷新任务列表' })).toBeNull();
  expect(screen.getByRole('button', { name: /^全部(?: |$)/ })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '清理旧记录' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /^进行中/ }));
  await act(() => vi.advanceTimersByTimeAsync(10500));
  expect(screen.getByText('?tab=runs&keep=yes&view=active')).toBeVisible();
  const before = fetcher.mock.calls.length;
  fireEvent.click(screen.getByText('重新检查'));
  await act(async () => {});
  expect(fetcher.mock.calls.length).toBeGreaterThan(before);
  expect(fetcher.mock.calls.every(([url]) => url.startsWith('/api/activity/runs'))).toBe(true);
  fireEvent.click(screen.getByRole('tab', { name: /备份与恢复/ }));
  expect(screen.getByText('?tab=maintenance&keep=yes')).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.slice(-3).map(([url]) => url)).toEqual(
    Array(3).fill('/api/maintenance/backups'),
  );
});

it('readiness 故障时仍能查询清理异常直链并切入备份', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/readiness') return Response.json({ detail: '健康服务中断' }, { status: 503 });
    if (url.includes('/activity/management')) return Response.json({ items: [] });
    if (url.includes('/asset-deletions') || url.includes('/deletion'))
      return Response.json({}, { status: 404 });
    if (url === overviewPath) return Response.json(overview);
    if (url === '/api/coding-bridge') return Response.json(disabledBridge);
    if (url.includes('settings')) return Response.json(settings);
    if (url.includes('model-health')) return Response.json(empty);
    return Response.json(backups);
  });
  render(
    <MemoryRouter initialEntries={['/system?deletion=missing']}>
      <SystemPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText('所选清理当前无需重试。')).toBeVisible();
  expect(screen.queryByRole('region', { name: '总体状态' })).toBeNull();
  expect(screen.getByRole('region', { name: '访问保护与模型服务稳定性' })).toBeVisible();
  fireEvent.click(screen.getByRole('tab', { name: /备份与恢复/ }));
  expect(screen.getByRole('region', { name: '备份与恢复' })).toBeVisible();
});

it('运行记录翻页后重新检查复位分页保护，后续活动变化自动刷新列表', async () => {
  vi.useFakeTimers();
  let revision = 0;
  const fetcher = vi.fn(async (url: string) => {
    if (url.startsWith('/api/activity?')) return Response.json({ revision });
    if (url.startsWith('/api/activity/runs?'))
      return Response.json({ items: [], next_cursor: url.includes('cursor=') ? null : 'next' });
    throw new Error('未预期的请求 ' + url);
  });
  const firstPages = () => fetcher.mock.calls.filter(([url]) =>
    url.startsWith('/api/activity/runs?') && !url.includes('cursor=')).length;
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter initialEntries={['/system?tab=runs&view=all']}>
      <ApplicationActivity version={0}><SystemPage /></ApplicationActivity>
    </MemoryRouter>,
  );
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '加载更多运行' }));
  await act(async () => {});
  const before = firstPages();
  revision++;
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByText('任务状态有更新，刷新后显示最新列表。')).toBeVisible();
  expect(firstPages()).toBe(before);
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await act(async () => {});
  expect(firstPages()).toBe(before + 1);
  expect(screen.queryByText('任务状态有更新，刷新后显示最新列表。')).toBeNull();
  revision++;
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(firstPages()).toBe(before + 2);
});
