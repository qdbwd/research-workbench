import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { RuntimeRows } from '../system/SystemPage';
import { ExperimentDialog } from './ExperimentDialog';
import { RunCard } from './ExperimentRuns';
import { RunLogs } from './RuntimeRun';
import { AssetFields, RuntimeFields } from './RuntimeFields';
import { ExperimentLiveStrip, liveKind } from './ExperimentLiveStrip';
import { DownloadApproval } from '../sources/DownloadApproval';
import { ExportCard } from './ExperimentExport';
import { WorkspaceContext } from '../../shared/state/workspace';
import { mountProblem, mountsInput, type ReadinessRuntimes } from './runtimeContract';
import type { Attempt, Detail, RunDetail } from './experimentApi';
import type { ResearchTask } from './api';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const base = { asset_id: 'data', alias: 'data-1', visibility: 'shared' } as const;
it('E02 别名正则、不同别名同资产跨可见性、上限与提交字段白名单', () => {
  expect(mountProblem([base, { ...base, asset_id: 'other' }])).toMatch(/重复/);
  expect(mountProblem([base, { ...base, alias: 'other', visibility: 'verifier_only' }])).toMatch(
    /同一资产/,
  );
  expect(mountProblem([{ ...base, alias: 'a'.repeat(65) }])).toMatch(/64/);
  expect(mountProblem([{ ...base, alias: '../bad' }])).toMatch(/别名/);
  const sixteen = Array.from({ length: 16 }, (_, i) => ({ ...base, alias: 'input.' + i }));
  expect(mountProblem(sixteen)).toBe('');
  expect(mountProblem([...sixteen, { ...base, alias: 'overflow' }])).toMatch(/16/);
  expect(mountsInput([{ ...base, ...{ asset_name_snapshot: '保留于只读视图' } }])).toEqual([base]);
});
const s = {
  id: 's',
  title: '试验',
  status: 'draft',
  runtime_profile: 'cpu-lite',
  verifier_mode: 'cpu-lite',
  asset_mounts: [],
  input_manifest: [],
  verifier_sha256: 'abc',
  timeout_seconds: 30,
} as unknown as Detail;
it.each([
  { runtime_profile: 'gpu-pytorch' },
  { verifier_mode: 'same-profile' },
  { asset_mounts: [base] },
])('E02 并发改变任一环境/裁判/挂载字段时旧锁定弹窗不能覆盖', (delta) => {
  const view = (v: Detail) => (
    <MemoryRouter>
      <ExperimentDialog
        series={v}
        task={{ id: 't' } as ResearchTask}
        action="lock"
        onSuccess={() => {}}
        onConflict={() => {}}
        onClose={() => {}}
      />
    </MemoryRouter>
  );
  const { rerender } = render(view(s));
  rerender(view({ ...s, ...delta } as Detail));
  expect(screen.getByRole('button', { name: '确认锁定评测裁判' })).toBeDisabled();
  expect(screen.getByText(/草稿已更新/)).toBeVisible();
});
it('E05 切换阶段和轮次立即中止旧请求，迟到的正文不会串入新日志', async () => {
  const pending: { url: string; signal: AbortSignal; reply: (r: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    (url: string, init: RequestInit) =>
      new Promise<Response>((reply) => pending.push({ url, signal: init.signal!, reply })),
  );
  const view = (id: string) => (
    <RunLogs
      key={id}
      run={{ id, status: 'running', artifacts: [] } as unknown as RunDetail}
      url={'/api/research/' + id}
    />
  );
  const { rerender } = render(view('first'));
  await waitFor(() => expect(pending).toHaveLength(1));
  fireEvent.click(screen.getByRole('combobox', { name: '日志阶段' }));
  fireEvent.click(screen.getByRole('option', { name: /阶段 2/ }));
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[0].signal.aborted).toBe(true);
  rerender(view('second'));
  await waitFor(() => expect(pending).toHaveLength(3));
  expect(pending[1].signal.aborted).toBe(true);
  await act(async () => {
    pending.forEach((p, i) =>
      p.reply(
        Response.json({
          experiment_id: i === 2 ? 'second' : 'first',
          stage: 'all',
          offset: 0,
          next_offset: 3,
          total_bytes: 3,
          eof: false,
          truncated: false,
          text: i === 2 ? '新日志' : '旧日志',
        }),
      ),
    );
  });
  expect(screen.getByText('新日志')).toBeVisible();
  expect(screen.queryByText('旧日志')).toBeNull();
});
it('E07 表单必填、中文三类、保存后刷新工作区与当前运行', async () => {
  const refresh = vi.fn(),
    globalRefresh = vi.fn();
  const posts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ id: 'asset-ok' });
  });
  const run = {
    id: 'e',
    series_id: 's',
    branch_id: 'b',
    export_summary: {
      can_promote: true,
      expires_at: null,
      sample_paths: [],
      file_count: 1,
      bytes: 1,
    },
  } as unknown as Attempt;
  render(
    <WorkspaceContext.Provider value={{ version: 0, refresh: globalRefresh }}>
      <MemoryRouter>
        <ExportCard taskId="t" run={run} refresh={refresh} />
      </MemoryRouter>
    </WorkspaceContext.Provider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '保存为数据与模型' }));
  fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
  expect(screen.getByText(/请填写.*资产名称/)).toBeVisible();
  expect(posts).toHaveLength(0);
  fireEvent.change(screen.getByLabelText('资产名称'), { target: { value: '  其他产出 ' } });
  fireEvent.click(screen.getByRole('combobox', { name: '资产分类' }));
  for (const n of ['模型权重', '数据集', '其他数据包'])
    expect(screen.getByRole('option', { name: n })).toBeVisible();
  fireEvent.click(screen.getByRole('option', { name: '其他数据包' }));
  fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(globalRefresh).toHaveBeenCalledTimes(1));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(posts[0]).toEqual({
    name: '其他产出',
    category: 'artifact',
    tags: [],
    notes: '',
    operation_id: expect.any(String),
  });
});
it.each([
  ['awaiting_approval', {}, 'awaiting'],
  ['running', { execution_stage: 'stage2' }, 'running'],
  ['approved', { queue_position: 2 }, 'queue'],
  ['failed', { failure_category: 'runtime_error' }, 'failed'],
  ['completed', { export_summary: { can_promote: true } }, 'export'],
  ['completed', {}, null],
])('E08 分支轮次 %s 只产生关联实况', (status, extra, kind) => {
  const input = { status, series_id: 's', ...(extra as object) } as Attempt;
  expect(liveKind(input)).toBe(kind);
  expect(liveKind({ ...input, series_id: null })).toBeNull();
});
const healthy = {
  provisioner_enabled: true,
  provisioner_ok: true,
  stale: false,
  ready_profile_ids: ['cpu-lite'],
  gpu_available: true,
  gpu_name: '测试显卡',
  free_vram_mib: 1024,
  total_vram_mib: 8192,
  tei_active: false,
  low_vram_warning: false,
  active_gpu_jobs: 1,
  queued_gpu_jobs: 2,
} satisfies ReadinessRuntimes;
it.each([
  [null, '暂无多环境运行信息'],
  [{ provisioner_enabled: false }, '多环境执行器未启用'],
  [{ stale: true }, '状态待刷新'],
  [{ provisioner_ok: false }, '多环境执行器未就绪'],
  [{ gpu_available: false }, '仅 CPU 档可用'],
  [{ low_vram_warning: true, tei_active: true }, '显存偏低'],
])('E09 就绪响应独立观测 %s', (d, label) => {
  render(<RuntimeRows value={d ? { ...healthy, ...(d as object) } : null} />);
  expect(screen.getByText(new RegExp(String(label)))).toBeVisible();
});

it('R1 P1-3 已取消和已驳回轮次不是实验故障', () => {
  for (const status of ['cancelled', 'rejected']) {
    expect(
      liveKind({ status, series_id: 's', failure_category: 'cancelled' } as Attempt),
    ).toBeNull();
  }
});
it('R1 P1-3 真实实况条与下载审批共存：新取消轮次不遮挡同分支显存故障', async () => {
  const runs = [
    {
      id: 'oom',
      series_id: 's',
      branch_id: 'b',
      created_at: '2026-01-01',
      iteration_no: 3,
      status: 'failed',
      failure_category: 'gpu_oom',
      hypothesis_delta: '第三轮',
    },
  ];
  const job = {
    id: 'download',
    conversation_id: 'chat',
    status: 'awaiting_approval',
    display_name: '评测集',
    uri: '资料集',
    allow_patterns: [],
    preflight_json: {},
    estimated_bytes: null,
  };
  const read = vi.fn(async (path: string) => {
    if (path.startsWith('/api/downloads?'))
      return Response.json({ items: [job], pending_approval_count: 1, active_count: 0 });
    if (path.includes('/experiments?')) return Response.json({ enabled: true, items: runs });
    return Response.json({});
  });
  vi.stubGlobal('fetch', read);
  const view = (revision: string) => (
    <MemoryRouter>
      <DownloadApproval conversationId="chat" revision={revision} />
      <ExperimentLiveStrip
        task={{ id: 't', title: '测试', status: 'open' } as ResearchTask}
        revision={revision}
        branch="b"
        readonly={false}
        openCompanion={vi.fn()}
      />
    </MemoryRouter>
  );
  const { rerender } = render(view('1'));
  expect(await screen.findByRole('region', { name: '待批准操作' })).toBeVisible();
  expect(await screen.findByRole('article', { name: '显卡显存不足' })).toBeVisible();
  runs.push({
    ...runs[0],
    id: 'cancel',
    status: 'cancelled',
    failure_category: 'cancelled',
    iteration_no: 4,
    hypothesis_delta: '第四轮',
    created_at: '2026-01-02',
  });
  await act(async () => {
    rerender(view('2'));
  });
  expect(read.mock.calls.filter(([path]) => path.includes('/experiments?')).length).toBeGreaterThan(
    1,
  );
  expect(screen.queryByRole('article', { name: '运行已取消' })).not.toBeInTheDocument();
  expect(screen.getByRole('article', { name: '显卡显存不足' })).toHaveTextContent('第三轮');
  expect(screen.getByRole('region', { name: '待批准操作' })).toHaveTextContent('评测集');
});
it.each(['推进轮询时钟', '切回可见'])(
  'R1 P1-4 运行中的日志到达 EOF 后不再请求：%s',
  async (action) => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const fetch = vi.fn(async () =>
      Response.json({
        experiment_id: 'r',
        stage: 'all',
        offset: 0,
        next_offset: 3,
        total_bytes: 3,
        eof: true,
        truncated: false,
        text: '末行',
      }),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      await act(async () => {
        render(
          <RunLogs
            url="/api/research/r"
            run={{ id: 'r', status: 'running', artifacts: [] } as unknown as RunDetail}
          />,
        );
      });
      expect(screen.getByText('末行')).toBeVisible();
      expect(fetch).toHaveBeenCalledTimes(1);
      if (action === '切回可见') {
        visibility.mockReturnValue('hidden');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        visibility.mockReturnValue('visible');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      } else await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('R1 P2 终态标准输出只从日志流显示一次，错误输出仍保留', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      experiment_id: 'r',
      stage: 'all',
      offset: 0,
      next_offset: 2,
      total_bytes: 2,
      eof: true,
      truncated: false,
      text: '唯一输出',
    }),
  );
  render(
    <RunLogs
      url="/api/research/r"
      run={
        {
          id: 'r',
          status: 'completed',
          artifacts: [],
          stdout_preview: '唯一输出',
          stderr_preview: '独立错误',
        } as unknown as RunDetail
      }
    />,
  );
  expect(await screen.findAllByText('唯一输出')).toHaveLength(1);
  expect(screen.getByText('独立错误')).toBeVisible();
});
it('R1 P2 已挂载的清理和删除资产仍显示相应提示，目录缺省上限保留旧超时', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], total: 0 }));
  const series = {
    ...s,
    timeout_seconds: 300,
    asset_mounts: ['evicted', 'deleted'].map((current_status, i) => ({
      ...base,
      asset_id: 'a' + i,
      alias: 'a' + i,
      asset_name_snapshot: '样本' + i,
      current_status,
    })),
  } as unknown as Detail;
  render(
    <>
      <RuntimeFields series={series} />
      <AssetFields series={series} />
    </>,
  );
  expect(await screen.findByText('资产仓暂无可挂载资产。')).toBeVisible();
  expect(screen.getByText(/本地文件已清理，可在资产仓重新下载/)).toBeVisible();
  expect(screen.getByText(/原资产已删除，仅保留历史快照/)).toBeVisible();
  expect(screen.getByRole('spinbutton', { name: /单轮硬超时/ })).toHaveAttribute('max', '300');
});
it('R1 P2 实况详情读取失败可关闭，实况条和后续操作保留', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/experiments?'))
      return Response.json({
        enabled: true,
        items: [
          {
            id: 'r',
            series_id: 's',
            branch_id: 'b',
            status: 'awaiting_approval',
            iteration_no: 1,
            created_at: '2026-01-01',
          },
        ],
      });
    if (url.endsWith('/experiments/r'))
      return Response.json({ detail: '暂时无法读取详情' }, { status: 503 });
    return Response.json({});
  });
  render(
    <MemoryRouter>
      <ExperimentLiveStrip
        task={{ id: 't', status: 'open' } as ResearchTask}
        branch="b"
        revision="1"
        readonly={false}
        openCompanion={vi.fn()}
      />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: '审阅并决策' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法读取详情');
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '审阅并决策' })).toBeEnabled();
});

it('UX-1 多项实况按待审、运行、排队、故障、产出排序，默认仅一张；单张没有展开条', async () => {
  const item = (id: string, status: string, day: number, extra: object = {}) => ({
    id, status, branch_id: 'b', series_id: 's', iteration_no: day,
    created_at: '2026-12-' + String(day).padStart(2, '0'),
    hypothesis_delta: id, ...extra,
  });
  // 新的产出时间晚于待审；同类别仍取最新，不以任务返回顺序充当优先级。
  let items = [
    item('新产出', 'completed', 8, { export_summary: { can_promote: true, bytes: 10 } }),
    item('新故障', 'failed', 7, { failure_category: 'gpu_oom' }),
    item('排队', 'approved', 6, { execution_stage: 'queued', queue_position: 2 }),
    item('正在运行', 'running', 5),
    item('新待审', 'awaiting_approval', 2),
    item('旧待审', 'awaiting_approval', 1),
  ];
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(url.includes('/experiments?') ? { items, enabled: true } : { profiles: [] }),
  );
  const view = (revision: string) => (
    <MemoryRouter>
      <ExperimentLiveStrip task={{ id: 't', status: 'open' } as ResearchTask}
        branch="b" revision={revision} readonly={false} openCompanion={vi.fn()} />
    </MemoryRouter>
  );
  const { rerender } = render(view('1'));
  await screen.findByRole('article', { name: '等待审批' });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('article')).toHaveTextContent('新待审');
  expect(screen.getByRole('button', { name: '查看详情' })).toBeVisible();
  const toggle = screen.getByRole('button', { name: /还有 4 项实验实况.*展开全部/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  const cards = screen.getAllByRole('article');
  expect(cards).toHaveLength(5);
  ['查看详情','查看日志','查看队列','查看归因','查看榜单'].forEach((name, index) => {
    expect(within(cards[index]).getByRole('button', { name: new RegExp('^' + name + '$') })).toBeVisible();
  });
  expect(screen.queryByText(/旧待审/)).not.toBeInTheDocument();
  const collapse = screen.getByRole('button', { name: /还有 4 项实验实况.*收起/ });
  expect(collapse).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(collapse);
  expect(screen.getAllByRole('article')).toHaveLength(1);
  items = [items[1]];
  rerender(view('2'));
  await screen.findByRole('button', { name: '查看归因' });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /还有.*项实验实况/ })).not.toBeInTheDocument();
});
it('UX-2 仅精确 attempt 的详情卡定位一次；切入 view=logs 再定位，刷新不抢视口', async () => {
  const proto = HTMLElement.prototype;
  const prev = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView');
  const scroll = vi.fn();
  Object.defineProperty(proto, 'scrollIntoView', { configurable: true, value: scroll });
  try {
    const response = { id: 'round', status: 'running', branch_id: 'b', series_id: 's',
      iteration_no: 3, created_at: '2026-12-22', experiment_script: 'run()', artifacts: [] };
    const read = vi.fn(async (url: string) => Response.json(url.includes('/logs?') ? {
      experiment_id: 'round', stage: 'all', offset: 0, next_offset: 2, total_bytes: 2, eof: true, text: '实况日志',
    } : response));
    vi.stubGlobal('fetch', read);
    const view = (version: number) => (
      <MemoryRouter initialEntries={['/research/t?attempt=round-extra']}>
        <Link to="?attempt=round">定位轮次</Link>
        <Link to="?attempt=round&view=logs">定位日志</Link>
        <Link to="?attempt=round&view=logs&tab=experiments">同目标导航</Link>
        <RunCard id="round" task={{ id: 't' } as ResearchTask}
          version={version} branchArchived={false} taskReadonly={false} unavailable=""
          open={vi.fn()} refresh={vi.fn()} choose={vi.fn()} />
      </MemoryRouter>
    );
    const { rerender } = render(view(1));
    const heading = await screen.findByRole('heading', { name: '第 3 轮运行详情' });
    const card = heading.closest('section');
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: '定位轮次' }));
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(scroll).toHaveBeenLastCalledWith({ block: 'start' });
    expect(scroll.mock.contexts[0]).toBe(card);
    fireEvent.click(screen.getByRole('link', { name: '定位日志' }));
    expect(await screen.findByText('实况日志')).toBeVisible();
    expect(screen.getByRole('tab', { name: '实时日志' })).toHaveAttribute('aria-selected', 'true');
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(scroll.mock.contexts[1]).toBe(card);
    expect(scroll).toHaveBeenLastCalledWith({ block: 'start' });
    fireEvent.click(screen.getByRole('link', { name: '同目标导航' }));
    await act(async () => { rerender(view(2)); });
    expect(read.mock.calls.filter(([url]) => url.endsWith('/experiments/round'))).toHaveLength(2);
    expect(scroll).toHaveBeenCalledTimes(2);
  } finally {
    if (prev) Object.defineProperty(proto, 'scrollIntoView', prev);
    else Reflect.deleteProperty(proto, 'scrollIntoView');
  }
});
it('UX-3 运行日志的阶段标签与暂停/继续共用可折行的紧凑工具栏', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    experiment_id: 'r', stage: 'all', offset: 0, next_offset: 3, total_bytes: 3, eof: true, text: '已读取',
  }));
  render(<RunLogs url="/api/research/r" run={{ id: 'r', status: 'running', artifacts: [] } as unknown as RunDetail} />);
  await screen.findByText('已读取');
  const label = screen.getByRole('combobox', { name: '日志阶段' }).closest('label');
  expect(label).not.toBeNull();
  const toolbar = label!.parentElement!;
  expect(toolbar).toHaveClass('flex', 'flex-wrap', 'items-center', 'gap-2');
  const pause = within(toolbar).getByRole('button', { name: '暂停自动刷新' });
  expect(pause.parentElement).toBe(toolbar);
  fireEvent.click(pause);
  expect(within(toolbar).getByRole('button', { name: '继续自动刷新' }).parentElement).toBe(toolbar);
  expect(toolbar).not.toContainElement(screen.getByText('已读取'));
});
