import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ResearchExperimentsPage } from './ResearchExperimentsPage';
import { SystemPage } from '../system/SystemPage';
import { toolLabel } from '../../shared/toolLabels';
import { WorkspaceContext } from '../../shared/state/workspace';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const cpu = {
  id: 'cpu-lite',
  display_name: '轻量 Python',
  min_timeout_seconds: 1,
  max_timeout_seconds: 120,
  default_timeout_seconds: 30,
  gpu: false,
  availability: 'ready',
};
const gpu = {
  ...cpu,
  id: 'gpu-pytorch',
  display_name: '深度学习环境',
  min_timeout_seconds: 15,
  max_timeout_seconds: 1800,
  default_timeout_seconds: 300,
  gpu: true,
};
const profiles = [
  cpu,
  gpu,
  ...['image_missing', 'disabled', 'gpu_unavailable', 'provisioner_offline', 'unknown'].map(
    (availability, i) => ({
      ...gpu,
      id: 'blocked' + i,
      display_name: '候选环境' + i,
      availability,
    }),
  ),
];
const catalog = { profiles, gpu: { low_vram_warning: true, tei_active: true }, pools: {} };
const asset = {
  id: 'asset1',
  name: '评测样本',
  status: 'ready',
  category: 'dataset',
  byte_size: 1234,
  storage_kind: 'file',
  content_sha256: 'abc123',
};
const mount = {
  asset_id: 'asset1',
  alias: 'holdout',
  visibility: 'verifier_only',
  asset_name_snapshot: '历史样本',
  asset_category: 'dataset',
  storage_kind: 'file',
  asset_sha256: 'abc123',
  current_status: 'evicted',
  current_size_bytes: null,
};
const series = {
  id: 'ss',
  branch_id: 'bb',
  target_node_id: 'nn',
  title: '验证数据与模型',
  goal: '验证召回效果',
  status: 'draft',
  runtime_profile: 'cpu-lite',
  verifier_mode: 'cpu-lite',
  asset_mounts: [],
  timeout_seconds: 30,
  metric_spec: { primary_metric: '分数', direction: 'maximize', constraints: [], seed: 0 },
  verifier_script: 'print(0)',
  verifier_sha256: 'abc',
  design_plan: null,
  input_manifest: [],
  auto_loop_config: {},
  run_counts: {},
  leaderboard: [],
};
const run = {
  id: 'ee',
  branch_id: 'bb',
  series_id: 'ss',
  iteration_no: 1,
  status: 'awaiting_approval',
  artifacts: [],
  created_at: '2026-01-01',
  hypothesis_delta: '检查增益',
  experiment_script: 'score()',
  runtime_profile: 'gpu-pytorch',
  verifier_mode: 'cpu-lite',
  helper_files: [
    { path: 'lib/score.py', content: 'helper_score()', sha256: 'abc', size_bytes: 10 },
  ],
};
const task = {
  id: 'tt',
  title: '实验任务',
  status: 'open',
  control_version: 1,
  main_branch_id: 'bb',
  write_branch_id: 'bb',
  head: { id: 'rr', branch_id: 'bb', state: {} },
};
const summary = {
  bytes: 2048,
  file_count: 2,
  sample_paths: ['model.bin'],
  expires_at: '2099-01-01T00:00:00Z',
  exported_asset_id: null,
  can_promote: true,
  promoted_by: null,
};
const assetError = (code: string) => ({ code, error_code: code, request_id: 'req-r1' });
function fixture(
  opts: {
    s?: object;
    r?: object;
    promote?: boolean;
    error?: { payload: object; status: number };
    assets?: (typeof asset)[];
  } = {},
) {
  const a = { ...run, ...opts.r };
  const s = { ...series, ...opts.s, ...(opts.r && { status: 'locked', leaderboard: [a] }) };
  const calls: {
    u: string;
    method?: string;
    body?: Record<string, unknown>;
    signal?: AbortSignal | null;
  }[] = [];
  const refresh = vi.fn();
  vi.stubGlobal('fetch', async (u: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ u, method: init.method, body, signal: init.signal });
    if (body && opts.error) return Response.json(opts.error.payload, { status: opts.error.status });
    if (u.includes('promote-export'))
      return Response.json(opts.promote ? { id: 'new' } : assetError('already_promoted'), {
        status: opts.promote ? 200 : 409,
      });
    if (u.includes('/runtime-profiles')) return Response.json(catalog);
    if (u.includes('/compute-assets'))
      return Response.json({
        items: opts.assets ?? [
          asset,
          { ...asset, id: 'asset2', name: '已清理样本', status: 'evicted' },
        ],
        total: opts.assets?.length ?? 2,
      });
    if (u.includes('/logs?')) {
      const offset = Number(new URL(u, 'http://local').searchParams.get('offset'));
      return Response.json({
        experiment_id: 'ee',
        stage: 'all',
        offset,
        next_offset: offset ? 8 : 4,
        eof: !!offset,
        total_bytes: 8,
        truncated: true,
        text: offset ? '第二段' : '第一段',
      });
    }
    if (u.includes('/experiments/')) return Response.json(a);
    if (u.includes('/experiments'))
      return Response.json({ enabled: true, items: opts.r ? [a] : [] });
    if (u.includes('/experiment-series/')) return Response.json(s);
    if (u.includes('/experiment-series')) return Response.json([s]);
    if (u.includes('/branches')) return Response.json({ items: [] });
    if (u.includes('/map')) return Response.json({ nodes: [] });
    return Response.json(task);
  });
  render(
    <WorkspaceContext.Provider value={{ version: 0, refresh }}>
      <MemoryRouter initialEntries={['/research/tt?branch=bb']}>
        <Routes>
          <Route path="/research/:taskId" element={<ResearchExperimentsPage />} />
        </Routes>
      </MemoryRouter>
    </WorkspaceContext.Provider>,
  );
  return { calls, refresh };
}
const click = async (label: string | RegExp, role = 'button') =>
  fireEvent.click(await screen.findByRole(role, { name: label }));
it('E01 目录禁选五类不可用档，保留合法超时并修正越界值，轻量裁判解释可访问', async () => {
  fixture();
  await click('修订草稿');
  await click('运行环境', 'combobox');
  expect(
    screen.getAllByRole('option').filter((e) => e.getAttribute('aria-disabled') === 'true'),
  ).toHaveLength(5);
  const timeout = screen.getByRole('spinbutton', { name: /单轮硬超时/ });
  fireEvent.change(timeout, { target: { value: '75' } });
  await click('深度学习环境', 'option');
  expect(timeout).toHaveValue(75);
  expect(timeout).toHaveAttribute('max', '1800');
  expect(screen.getByText(/显存.*向量服务|向量服务.*显存/)).toBeVisible();
  fireEvent.change(timeout, { target: { value: '500' } });
  await click('运行环境', 'combobox');
  await click('轻量 Python', 'option');
  expect(timeout).toHaveValue(30);
  const judge = screen.getByRole('combobox', { name: '阶段 2 裁判模式' });
  expect(judge).toHaveAccessibleDescription(/轻量/);
  fireEvent.click(judge);
  expect(screen.getByRole('option', { name: /同一环境/ })).toHaveAttribute('aria-disabled', 'true');
});
it('E02 资产禁选、别名双向保真，非法输入留在弹窗且不发送', async () => {
  const { calls } = fixture();
  await click('修订草稿');
  await click('选择挂载资产', 'combobox');
  expect(screen.getByRole('option', { name: /已清理样本/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await click(/评测样本/, 'option');
  await click('添加挂载');
  const alias = screen.getByLabelText('挂载别名 1');
  fireEvent.change(alias, { target: { value: '坏 别名' } });
  await click('保存草稿修订');
  expect(calls.filter((c) => c.body)).toHaveLength(0);
  expect(screen.getAllByText(/别名.*字母/).length).toBeGreaterThan(0);
  fireEvent.change(alias, { target: { value: 'test.42' } });
  await click('保存草稿修订');
  expect(calls.find((c) => c.body)?.body?.asset_mounts).toEqual([
    { asset_id: 'asset1', alias: 'test.42', visibility: 'shared' },
  ]);
});
it('E03 合并真值、显示历史快照而不请求失效资产、锁定前列出挂载别名', async () => {
  const { calls } = fixture({
    s: {
      asset_mounts: [
        mount,
        { ...mount, asset_id: 'gone', alias: 'old', current_status: 'deleted' },
      ],
    },
  });
  expect(await screen.findByText(/2 份仅裁判可见真值/)).toBeVisible();
  await click(/只读输入与挂载资产/, 'tab');
  expect(screen.getByText('./assets/holdout')).toBeVisible();
  expect(screen.getByText(/本地文件已清理/)).toBeVisible();
  expect(screen.getByText(/原资产已删除/)).toBeVisible();
  await click('锁定评测裁判');
  expect(within(screen.getByRole('dialog')).getByText(/holdout/)).toBeVisible();
  expect(calls.some((c) => c.u.includes('/compute-assets/gone'))).toBe(false);
});
it('E04 代码差异保持首位，文件选择器与审批弹窗都能只读切换辅助包', async () => {
  fixture({ r: {} });
  await click(/代码文件（2）/, 'tab');
  await click('lib/score.py');
  expect(screen.getByText('helper_score()')).toBeVisible();
  await click('审阅并决策（批准 / 驳回）');
  const d = screen.getByRole('dialog');
  fireEvent.click(within(d).getByRole('button', { name: /代码文件|完整脚本/ }));
  fireEvent.click(within(d).getByRole('button', { name: 'lib/score.py' }));
  expect(within(d).getByText('helper_score()')).toBeVisible();
});
it('E05 队列位次、真实字节游标、分段增量、截断提示，运行中不下载归档', async () => {
  const { calls } = fixture({
    r: { status: 'running', execution_stage: 'stage1', queue_position: 3 },
  });
  expect((await screen.findAllByText(/排队第 3 位/)).length).toBeGreaterThan(0);
  await click('实时日志', 'tab');
  expect(await screen.findByText(/第一段.*第二段/s)).toBeVisible();
  expect(screen.getByText(/截断/)).toBeVisible();
  expect(
    calls.some(
      (c) =>
        c.u.includes('/logs?') && new URL(c.u, 'http://local').searchParams.get('offset') === '4',
    ),
  ).toBe(true);
  await click('暂停自动刷新');
  expect(screen.getByRole('button', { name: '继续自动刷新' })).toBeVisible();
  expect(screen.queryByRole('link', { name: /下载完整/ })).toBeNull();
});
it.each([
  ['gpu_oom', '显卡显存不足'],
  ['ram_oom', '容器内存不足'],
  ['disk_quota_exceeded', '单轮磁盘产出超限'],
  ['timeout', '运行超时已安全终止'],
  ['cancelled', '运行已取消'],
  ['infra_error', '运行环境异常'],
  ['runtime_error', '脚本运行报错'],
])('E06 %s 只显示中文与权威原因', async (code, title) => {
  fixture({ r: { status: 'failed', failure_category: code, failure_hint: '缩小每批样本数' } });
  expect(await screen.findByText(title)).toBeVisible();
  expect(screen.getByText('缩小每批样本数')).toBeVisible();
  expect(screen.queryByText(code)).toBeNull();
});
it('E07 转正同参重用幂等键，改名新键，失败仍可编辑', async () => {
  const { calls } = fixture({ r: { status: 'completed', export_summary: summary } });
  await click('保存为数据与模型');
  const d = screen.getByRole('dialog');
  const save = () => fireEvent.click(within(d).getByRole('button', { name: '确认保存' }));
  const n = within(d).getByLabelText('资产名称');
  fireEvent.change(n, { target: { value: '新权重' } });
  save();
  await screen.findByText(/产出已保存/);
  save();
  await screen.findByText(/产出已保存/);
  fireEvent.change(n, { target: { value: '新权重二' } });
  save();
  await screen.findByText(/产出已保存/);
  const writes = calls.filter((c) => c.u.includes('promote-export')).map((c) => c.body!);
  expect(writes).toHaveLength(3);
  expect(writes[0]).toEqual(writes[1]);
  expect(writes[2].operation_id).not.toBe(writes[0].operation_id);
});
it.each([
  ['user', '由你保存'],
  ['agent', '由研发助手自动保存'],
  [null, '已过期'],
])('E07 已保存与过期四态：%s', async (who, label) => {
  fixture({
    r: {
      status: 'completed',
      export_summary: {
        ...summary,
        can_promote: false,
        promoted_by: who,
        exported_asset_id: who ? 'asset-new' : null,
        expires_at: '2025-01-01',
      },
    },
  });
  expect(await screen.findByText(new RegExp(label!))).toBeVisible();
  if (who)
    expect(screen.getByRole('link', { name: /资产仓/ })).toHaveAttribute(
      'href',
      '/sources?tab=assets',
    );
  else expect(screen.getByRole('button', { name: '保存为数据与模型' })).toBeDisabled();
});
it('E08 实况、下载审批与追问锚点在聊天输入区共享有界滚动容器，不新建事件流', () => {
  const chat = readFileSync(resolve('src/features/chat/ChatPage.tsx'), 'utf8');
  expect(chat).toMatch(/composerContextSlot=\{<div[^>]*max-h-\[36dvh\][^>]*overflow-auto/s);
  expect(chat).toContain('<ExperimentLiveStrip');
  expect(chat).toContain('<DownloadApproval');
  expect(chat).toContain('research.composerContextSlot');
});
it('E09 系统页从既有就绪响应观测多环境；保留基础、备份与队列区域', async () => {
  vi.stubGlobal('fetch', async (u: string) =>
    Response.json(
      u.includes('readiness')
        ? {
            status: 'ready',
            checked_at: 1,
            cached: false,
            layers: {
              process: { ok: true },
              foundation: {
                ok: true,
                database: { ok: true },
                migration: { ok: true },
                receipts: { ok: true },
                directories: { ok: true, items: {} },
              },
              execution: {
                ok: true,
                state: 'ready',
                worker_lease: true,
                active_runs: 0,
                redis: {},
              },
              backlog: { ok: true, queued_runs: 0, due_dispatches: 0, retrying_dispatches: 0 },
            },
            runtimes: { provisioner_enabled: false, ready_profile_ids: ['cpu-lite'] },
          }
        : u.includes('model-health')
          ? { channels: [], recent_failures: [], total_requests: 0 }
          : { available: false },
    ),
  );
  render(
    <MemoryRouter>
      <SystemPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText('多环境实验引擎')).toBeVisible();
  expect(screen.getByText(/多环境执行器未启用/)).toBeVisible();
  expect(screen.getByText('排队与投递积压')).toBeVisible();
  fireEvent.click(screen.getByRole('tab',{name:/备份与恢复/}));
  expect(screen.getByRole('region',{name:'备份与恢复'})).toBeVisible();
});
it('E10 工具名不用后端枚举', () => {
  expect(toolLabel('list_runtime_profiles')).toBe('查看可用实验环境');
  expect(toolLabel('promote_experiment_export')).toBe('保存实验产出为资产');
});

const submitDraftChange = async () => {
  await click('修订草稿');
  const timeout = screen.getByRole('spinbutton', { name: /单轮硬超时/ });
  fireEvent.change(timeout, { target: { value: '45' } });
  await click('保存草稿修订');
};
const submitExport = async () => {
  await click('保存为数据与模型');
  fireEvent.change(screen.getByLabelText('资产名称'), { target: { value: '新资产' } });
  await click('确认保存');
};
it.each([
  ['asset_evicted', 409, /资产.*清理/],
  ['asset_missing', 409, /资产.*不存在|找不到.*资产/],
  ['invalid_asset_mounts', 400, /挂载.*检查|检查.*挂载/],
  ['runtime_profile_unavailable', 409, /环境.*暂不可用/],
  ['invalid_runtime_profile', 400, /环境.*无效|选择.*有效.*环境/],
  ['timeout_out_of_profile_range', 400, /超时.*范围/],
  ['already_promoted', 409, /产出已保存/],
  ['export_expired', 409, /产出.*过期/],
  ['export_not_available', 409, /产出.*无法保存/],
  ['quota_exceeded', 409, /配额不足/],
  ['auto_promote_limit_reached', 409, /自动保存.*上限/],
  ['operation_conflict', 409, /操作.*冲突|请求.*冲突/],
] as const)('R1 P1-1 无 detail 的 %s 应向用户解释真实原因', async (code, status, expected) => {
  const error = { payload: assetError(code), status };
  const savingExport = /promot|export|quota|operation/.test(code);
  fixture(
    savingExport ? { error, r: { status: 'completed', export_summary: summary } } : { error },
  );
  await (savingExport ? submitExport() : submitDraftChange());
  const dialog = screen.getByRole('dialog');
  expect(await within(dialog).findByText(expected)).toBeVisible();
  expect(dialog).not.toHaveTextContent(code);
});
it.each(['草稿', '产出'])('R1 P1-1 %s 表单不会透出 422 校验数组', async (which) => {
  const error = {
    payload: {
      detail: [{ loc: ['body', 'name'], type: 'string_too_long', msg: 'String is too long' }],
    },
    status: 422,
  };
  const savingExport = which === '产出';
  fixture(
    savingExport ? { error, r: { status: 'completed', export_summary: summary } } : { error },
  );
  await (savingExport ? submitExport() : submitDraftChange());
  const dialog = screen.getByRole('dialog');
  expect(await within(dialog).findByText(/提交内容未通过检查/)).toBeVisible();
  expect(dialog).not.toHaveTextContent(/string_too_long|String is too long/);
});
it('R1 P1-2 切至 GPU 档而不改合法超时也发送原 30 秒', async () => {
  const { calls } = fixture();
  await click('修订草稿');
  await click('运行环境', 'combobox');
  await click('深度学习环境', 'option');
  expect(screen.getByRole('spinbutton', { name: /单轮硬超时/ })).toHaveValue(30);
  await click('保存草稿修订');
  expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({
    runtime_profile: 'gpu-pytorch',
    timeout_seconds: 30,
  });
});
it.each(['当前目录', '历史快照'])(
  'R1 P1-1 不同编号相同内容不能一份公开另一份仅裁判：%s',
  async (source) => {
    const snapshot = {
      ...mount,
      asset_id: 'old',
      alias: 'reserved',
      current_status: 'ready',
      asset_sha256: source === '当前目录' ? 'old-hash' : asset.content_sha256,
    };
    const assets =
      source === '当前目录' ? [asset, { ...asset, id: 'old', name: '历史目录项' }] : [asset];
    const { calls } = fixture({ s: { asset_mounts: [snapshot] }, assets });
    await click('修订草稿');
    await click('选择挂载资产', 'combobox');
    await click(/评测样本/, 'option');
    await click('添加挂载');
    const d = within(screen.getByRole('dialog'));
    expect(d.getByRole('alert')).toHaveTextContent(/同一内容|相同内容/);
    await click('保存草稿修订');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  },
);
it('R1 P1-1 保留同摘要不同存储类型的合法挂载，只发送白名单字段', async () => {
  const snapshot = { ...mount, asset_id: 'old', storage_kind: 'directory' };
  const { calls } = fixture({ s: { asset_mounts: [snapshot] } });
  await click('修订草稿');
  await click('选择挂载资产', 'combobox');
  await click(/评测样本/, 'option');
  await click('添加挂载');
  await click('保存草稿修订');
  expect(calls.find((c) => c.method === 'PATCH')?.body?.asset_mounts).toEqual([
    { asset_id: 'old', alias: 'holdout', visibility: 'verifier_only' },
    { asset_id: 'asset1', alias: 'asset', visibility: 'shared' },
  ]);
});
it('R1 P1-1 别名即使不是以点开头也不能包含连续两点', async () => {
  const { calls } = fixture({ s: { asset_mounts: [mount] } });
  await click('修订草稿');
  fireEvent.change(screen.getByLabelText('挂载别名 1'), { target: { value: 'data..set' } });
  expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(/别名/);
  await click('保存草稿修订');
  expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
});
