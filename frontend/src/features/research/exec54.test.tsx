import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { toolLabel } from '../../shared/toolLabels';
import { SystemPage } from '../system/SystemPage';
import { SeriesDetail } from './ExperimentSeries';
import { EmbeddedResearchExperiments } from './ResearchExperimentsPage';
import { Board } from './ExperimentRuns';
import { publishExperiment, type Detail } from './experimentApi';
import { CodingLiveStrip } from './CodingLiveStrip';
import type { ResearchTask } from './api';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const task = { id: 't', control_version: 7, status: 'open', head: { id: 'rev' } } as ResearchTask;
const series = {
  id: 's',
  branch_id: 'b',
  title: '排序消融',
  status: 'locked',
  auto_loop_config: {},
  metric_spec: { constraints: [] },
  input_manifest: [],
  leaderboard: [],
  run_counts: {},
} as unknown as Detail;
const bridge = {
  id: 'local',
  label: '测试电脑',
  online: true,
  status: 'online',
  revision: 3,
  default_agent: 'codex',
  default_timeout_seconds: 900,
  max_auto_clarify_rounds: 10,
  max_concurrent_acp: 1,
  capabilities: { agents: { codex: { available: true }, antigravity: { available: false } } },
};
const status = {
  feature_enabled: true,
  configured: true,
  bridge,
  active_delegations: [],
  active_acp_count: 0,
};
const job = {
  id: 'd',
  task_id: 't',
  series_id: 's',
  branch_id: 'b',
  repo_role: 'candidate',
  agent_kind: 'codex',
  status: 'running',
  goal: '测试目标',
  acp_session_id: 'acp',
  used_auto_clarify_rounds: 0,
  max_auto_clarify_rounds: 10,
  result_files_manifest: [],
  created_at: '2026-12-24T00:00:00Z',
};
const ready = {
  status: 'ready',
  layers: {
    process: { ok: true },
    foundation: { database: {}, migration: {}, receipts: {}, directories: { items: {} } },
    execution: { redis: { broker: {}, runtime: {} } },
    backlog: {},
  },
};
function stub(state: object = status, items: object[] = [], questions: object[] = [], failure = false) {
  const writes: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = vi.fn(async (url: string, o: RequestInit = {}) => {
    if (url.endsWith('/experiments/prior'))
      return Response.json({
        id: 'prior',
        branch_id: 'b',
        artifacts: [],
        iteration_no: 2,
        status: 'completed',
        created_at: job.created_at,
      });
    if (o.body) {
      const body = JSON.parse(String(o.body));
      writes.push({ url, body });
      if (failure) return Response.json({ code: 'revision_conflict' }, { status: 409 });
      return Response.json(
        url.endsWith('/pair')
          ? {
              bridge,
              pairing_token: 'test-only-once',
              bridge_command_hint: 'rw-bridge run --url http://localhost:8787',
            }
          : {},
      );
    }
    return Response.json(
      url === '/api/coding-bridge'
        ? state
        : url.endsWith('/coding-delegations')
          ? { items }
          : url.includes('/coding-delegations/')
            ? { delegation: items[0], clarifications: questions }
            : url.includes('/experiment-series')
              ? [series]
              : url.includes('readiness')
                ? ready
                : url.includes('model-health')
                  ? { channels: [], recent_failures: [], total_requests: 0 }
                  : {},
    );
  });
  vi.stubGlobal('fetch', fetcher);
  return { writes, fetcher };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function page(draft = false, readonly = false, refresh = vi.fn(), detail = series) {
  render(
    <MemoryRouter>
      <SeriesDetail
        task={task}
        series={{ ...detail, status: draft ? 'draft' : 'locked' }}
        version={1}
        branchArchived={false}
        taskReadonly={readonly}
        unavailable=""
        open={vi.fn()}
        refresh={refresh}
        choose={vi.fn()}
      />
    </MemoryRouter>,
  );
  await act(async () => {});
}
async function system(tab="integrations") {
  render(
    <MemoryRouter initialEntries={["/system?tab="+tab]}>
      <SystemPage />
    </MemoryRouter>,
  );
  await act(async () => {});
}
it.each([true, false])('ACP 详情返回前显示加载占位，完成后移除（成功 %s）', async (success) => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  const { fetcher } = stub();
  const initial = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, opts) => {
    if (url.endsWith('/experiment-series/s')) return pending;
    if (url.includes('/experiments')) return Response.json({ enabled: true, items: [] });
    if (url.includes('/map')) return Response.json({ nodes: [] });
    if (url.endsWith('/t?branch_id=b')) return Response.json(task);
    return initial(url, opts);
  });
  render(
    <MemoryRouter initialEntries={['/research/t?tab=experiments']}>
      <EmbeddedResearchExperiments taskId="t" branchId="b" />
    </MemoryRouter>,
  );
  await screen.findByText(series.title);
  const label = '正在读取实验系列详情…';
  expect(screen.getByText(label)).toHaveAttribute('role', 'status');
  await act(async () => {
    finish(success ? Response.json(series) : Response.json({ detail: '详情读取失败' }, { status: 400 }));
  });
  expect(screen.queryByText(label)).toBeNull();
  expect(screen.getByText(success ? /指标榜单与运行详情/ : /详情读取失败/)).toBeVisible();
});

it('F01 保留输入区和实验实况，复用唯一事件连接', () => {
  const chat = readFileSync('src/features/chat/ChatPage.tsx', 'utf8');
  expect(chat).toMatch(/composerContextSlot=[\s\S]*<CodingLiveStrip/);
  expect(chat).toContain('<ExperimentLiveStrip');
  expect(chat).toContain('<DownloadApproval');
  expect(chat).not.toContain('new EventSource');
  expect(
    readFileSync('src/features/research/experimentApi.ts', 'utf8').match(/new EventSource/g),
  ).toHaveLength(1);
});
it('F02 工具中文名', () => {
  expect(toolLabel('get_coding_bridge_status')).toBe('查看本机编码连接器');
  expect(toolLabel('propose_coding_delegation')).toBe('提议外部协同编码');
});
it('F03 配对凭证关闭即销毁', async () => {
  stub({ ...status, configured: false, bridge: null });
  await system();
  click(/生成配对凭证/);
  change(/连接器名称/, '工作站');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '生成配对凭证' }));
  expect(await screen.findByText('test-only-once')).toBeVisible();
  click(/妥善保存/);
  expect(screen.queryByText('test-only-once')).toBeNull();
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('test-only-once');
});
it('F03 租约过期即离线，即使记录仍为在线', async () => {
  stub({ ...status, bridge: { ...bridge, online: false } });
  await system();
  expect(screen.getByText(/不会.*自动续跑/)).toBeVisible();
});
it('F04 在途禁止撤销，设置校验、版本、同参重试与改参换号', async () => {
  const { writes } = stub({ ...status, active_delegations: [job], active_acp_count: 1 }, [], [], true);
  await system();
  expect(button('撤销凭证')).toBeDisabled();
  expect(button('撤销凭证')).toHaveAttribute('aria-describedby');
  click('修改设置');
  change(/单次默认超时/, '59');
  change(/澄清熔断轮数/, '3.5');
  change(/最大同时编码会话数/, '4');
  click('保存设置');
  expect(within(screen.getByRole('dialog')).getAllByRole('alert').length).toBeGreaterThanOrEqual(3);
  expect(writes).toHaveLength(0);
  change(/单次默认超时/, '60');
  change(/澄清熔断轮数/, '20');
  change(/最大同时编码会话数/, '2');
  for (const label of ['甲', '甲', '乙']) {
    change(/连接器名称/, label);
    click('保存设置');
    await act(async () => {});
  }
  expect(writes[0].body).toMatchObject({
    expected_revision: 3,
    default_timeout_seconds: 60,
    max_auto_clarify_rounds: 20,
    max_concurrent_acp: 2,
  });
  expect(writes[0].body.operation_id).toBeTruthy();
  expect(writes[0].body.operation_id).toBe(writes[1].body.operation_id);
  expect(writes[2].body.operation_id).not.toBe(writes[1].body.operation_id);
});
it('F05 停用仅查状态，不碰委派', async () => {
  const { fetcher } = stub({ ...status, feature_enabled: false });
  await page();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/coding-bridge']);
  expect(screen.queryByText(/外部协同编写/)).toBeNull();
});
it.each(['离线', '并发', '只读', '工具'])(
  'F05 %s 禁用，原因可见且仅连接器问题提供锚点',
  async (mode) => {
    stub({
      ...status,
      active_acp_count: mode === '并发' ? 1 : 0,
      bridge: {
        ...bridge,
        online: mode !== '离线',
        capabilities: mode === '工具' ? {} : bridge.capabilities,
      },
    });
    await page(true, mode === '只读');
    const b = button(/外部协同编写裁判/);
    expect(b).toBeDisabled();
    expect(document.getElementById(b.getAttribute('aria-describedby')!)).toBeVisible();
    if (mode === '只读') expect(screen.queryByRole('link', { name: /前往系统/ })).toBeNull();
    else
      expect(screen.getByRole('link', { name: /前往系统/ })).toHaveAttribute(
        'href',
        '/system#coding-bridge',
      );
  },
);
it('F06 目标与整数校验，空选项省略，快捷键提交', async () => {
  const { writes } = stub();
  await page();
  click(/外部协同编写实验/);
  change(/单次硬超时/, '3601');
  click(/批准并启动/);
  expect(screen.getAllByRole('alert').length).toBeGreaterThanOrEqual(2);
  change(/单次硬超时/, '3600');
  change(/指定模型/, '  ');
  change(/本次编码目标/, '  新目标  ');
  fireEvent.keyDown(screen.getByLabelText(/本次编码目标/), { key: 'Enter', ctrlKey: true });
  await waitFor(() => expect(writes.length).toBe(1));
  expect(writes[0].body).toMatchObject({
    goal: '新目标',
    expected_control_version: 7,
    timeout_seconds: 3600,
    repo_role: 'candidate',
    agent_kind: 'codex',
  });
  expect(writes[0].body).not.toHaveProperty('agent_model');
  expect(writes[0].body).not.toHaveProperty('parent_experiment_id');
});
it.each(['preparing', 'collecting', 'running'])(
  'F06 %s 无会话不可补充，锁住系列',
  async (statusName) => {
    stub(status, [{ ...job, status: statusName, acp_session_id: null }]);
    await page(true);
    for (const name of ['补充指示', '修订草稿', '锁定评测裁判', '归档系列', '开启有界自动迭代'])
      expect(button(name)).toBeDisabled();
  },
);
it.each([
  ['awaiting_approval', '批准委派'],
  ['cancelled', '已手动停止'],
  ['interrupted', '已断连中断'],
  ['failed', '编码失败'],
  ['timed_out', '编码超时'],
  ['completed', '提交断网评测'],
])('F07 %s 协同卡', async (state, label) => {
  stub(status, [
    { ...job, status: state, result_commit_sha: 'abcd1234ffff', preflight_status: 'passed' },
  ]);
  await page();
  expect(
    state === 'awaiting_approval' ? button(label) : screen.getByText(new RegExp(label)),
  ).toBeVisible();
  if (['completed', 'awaiting_approval'].includes(state))
    expect(button('开启有界自动迭代')).toHaveClass('button-secondary');
});
it.each(['pending_auto', 'awaiting_user'])('F07 %s 抢答与拍板绑定未决问题', async (state) => {
  const { writes } = stub(
    status,
    [{ ...job, status: state === 'pending_auto' ? 'running' : 'awaiting_user_clarification' }],
    [
      { id: 'old', status: 'answered', question: '原问题', answer: '旧回答' },
      { id: 'q', status: state, question: '是否改变指标？' },
    ],
  );
  await page();
  if (state === 'pending_auto') click(/亲自答复/);
  else {
    click(/查看全部澄清/);
    expect(screen.getByText(/旧回答/)).toBeVisible();
  }
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '不要改' } });
  fireEvent.keyDown(input, { ctrlKey: true, key: 'Enter' });
  expect(writes[0].url).toMatch(/clarifications\/q\/answer$/);
  expect(writes[0].body.answer).toBe('不要改');
});
it.each([
  ['允许', 'allow_always'],
  ['允许', 'allow_once'],
  ['拒绝', 'reject_once'],
  ['拒绝', 'reject_always'],
])('F07 %s 匹配 %s', async (label, kind) => {
  const options = ['allow_always', 'reject_always', kind].map((kind) => ({
    optionId: kind + '-id',
    kind,
  }));
  const { writes } = stub(status, [
    { ...job, status: 'awaiting_permission', pending_permission: { title: '运行检查', options } },
  ]);
  await page();
  click(new RegExp(label));
  expect(writes[0].body.option_id).toBe(kind + '-id');
});
it('F08 历史折叠、榜单七列、仅外部来源显示短版本', async () => {
  stub(status, [{ ...job, status: 'discarded', result_commit_sha: 'aaaa11112222' }]);
  await page();
  expect(screen.queryByText('aaaa1111')).toBeNull();
  click(/协同编码留痕/);
  expect(screen.getByText('aaaa1111')).toBeVisible();
  const run = {
    id: '1',
    status: 'completed',
    code_commit_sha: '1234567890',
    coding_agent_label: 'codex',
  };
  render(
    <Board
      series={{
        ...series,
        leaderboard: [
          { ...run, code_source: 'git_commit' },
          { ...run, id: '2', code_source: 'pg_inline' },
        ] as Detail['leaderboard'],
      }}
      choose={vi.fn()}
    />,
  );
  expect(screen.getAllByRole('columnheader')).toHaveLength(7);
  expect(screen.getAllByText(/Codex 12345678/)).toHaveLength(1);
  expect(screen.getByText(/Codex 12345678/)).toHaveClass('font-mono');
});
it('F09 独立预算与可选外部编码严格布尔', async () => {
  const { writes } = stub();
  await page();
  click('开启有界自动迭代');
  const toggle = screen.getByRole('switch');
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
  fireEvent.click(toggle);
  change(/指定模型/, '  ');
  click(/签发独立预算袋并启动/);
  expect(writes[0].body).toMatchObject({
    allow_external_coding: true,
    external_agent: 'codex',
    max_total_executions: 6,
  });
  expect(writes[0].body).not.toHaveProperty('external_model');
});
it('F10 两种编码事件复用实验事件桥', () => {
  const src = readFileSync('src/features/research/experimentApi.ts', 'utf8');
  for (const name of ['coding_delegation_updated', 'coding_clarification_updated'])
    expect(src).toContain(name);
  expect(readFileSync('src/features/chat/ChatPage.tsx', 'utf8')).toContain('isExperimentUpdate');
});
it('F03 加载、出错和停用均不伪装为未配对，可手动重试', async () => {
  const { fetcher } = stub({ ...status, feature_enabled: false });
  const initial = fetcher.getMockImplementation()!;
  let fail!: () => void;
  fetcher.mockImplementation((url, o) =>
    url === '/api/coding-bridge'
      ? new Promise((resolve) => {
          fail = () => resolve(Response.json({}, { status: 503 }));
        })
      : initial(url, o),
  );
  await system();
  const panel = within(screen.getByRole('region', { name: '本机编码连接器' }));
  expect(panel.getByRole('status')).toHaveTextContent(/正在获取/);
  await act(async () => fail());
  expect(panel.getByRole('alert')).toHaveTextContent(/无法读取/);
  fetcher.mockImplementation(initial);
  fireEvent.click(panel.getByRole('button', { name: '重试' }));
  expect(await panel.findByText(/当前部署已停用/)).toBeVisible();
  expect(panel.queryByText(/生成配对凭证/)).toBeNull();
});
it('F03 等待首次连接与启动引导', async () => {
  stub({ ...status, bridge: { ...bridge, status: 'pairing', online: false } });
  await system();
  expect(screen.getByText('等待本机首次连接')).toBeVisible();
  expect(screen.getByText(/rw-bridge run/)).toBeVisible();
});
it('F03 长名称、多并发与未上报版本的可用工具', async () => {
  const label = '研发'.repeat(50);
  stub({
    ...status,
    bridge: { ...bridge, label, max_concurrent_acp: 3 },
    active_acp_count: 3,
    active_delegations: [1, 2, 3].map((n) => ({ ...job, id: String(n), series_id: 's' + n })),
  });
  await system();
  expect(screen.getByText(label)).toBeVisible();
  expect(screen.getByText('Codex 可用').parentElement).not.toHaveTextContent('本机尚未检出');
  expect(screen.getAllByRole('link', { name: /前往实验/ })).toHaveLength(3);
});
it('F04 连接器被重新配对时，旧撤销窗口即使版本号相同也不能撤销新连接器', async () => {
  const data = { ...status };
  const { writes } = stub(data);
  await system();
  click('撤销凭证');
  data.bridge = { ...bridge, id: 'other' };
  click('重新检查');
  await act(async () => {});
  expect(button('确认撤销凭证')).toBeDisabled();
  expect(writes).toHaveLength(0);
});
it('F06 不可用项禁选，切换工具仍保留目标', async () => {
  const data = { ...status };
  stub(data);
  await page();
  click('外部协同编写实验');
  change(/本次编码目标/, '固定语料');
  const combo = screen.getByRole('combobox', { name: '选用外部编程智能体' });
  fireEvent.click(combo);
  expect(screen.getByRole('option', { name: /Antigravity/ })).toHaveAttribute('aria-disabled', 'true');
  fireEvent.keyDown(combo, { key: 'Escape' });
  data.bridge = {
    ...bridge,
    capabilities: { agents: { codex: { available: true }, antigravity: { available: true } } },
  };
  await act(async () => publishExperiment(job));
  fireEvent.click(combo);
  fireEvent.click(screen.getByRole('option', { name: /Antigravity/ }));
  expect(screen.getByLabelText(/本次编码目标/)).toHaveValue('固定语料');
});
it('F07 准入拒绝给出原因，允许重派与作废，禁止送评', async () => {
  stub(status, [
    {
      ...job,
      status: 'completed',
      preflight_status: 'rejected',
      result_commit_sha: 'bbbb',
      preflight_error: '脚本跨阶段导入',
    },
  ]);
  await page();
  expect(screen.getByText(/脚本跨阶段导入/)).toBeVisible();
  expect(button('说明问题重新委派')).toBeEnabled();
  expect(button('作废本次交卷')).toBeEnabled();
  expect(screen.queryByText(/提交断网评测/)).toBeNull();
});
it('F07 已送评的版本不能作废或重复送评', async () => {
  stub(status, [
    {
      ...job,
      status: 'completed',
      preflight_status: 'passed',
      result_commit_sha: 'bbbb',
      applied_experiment_id: 'run',
    },
  ]);
  await page();
  expect(screen.getByText('已送入断网评测')).toBeVisible();
  expect(screen.queryByText(/作废本次交卷|提交断网评测/)).toBeNull();
});
it('F09 离线开关展示原因，关闭时只提交 false', async () => {
  const { writes } = stub({ ...status, bridge: { ...bridge, online: false } });
  await page();
  click('开启有界自动迭代');
  const toggle = screen.getByRole('switch');
  expect(toggle).toBeDisabled();
  expect(toggle).toHaveAccessibleDescription(/离线/);
  click('签发独立预算袋并启动');
  expect(writes[0].body.allow_external_coding).toBe(false);
  expect(writes[0].body).not.toHaveProperty('external_agent');
});
it('F10 聊天只读分支禁用，完整记录指向当前系列，切分支清空草稿并中止旧请求', async () => {
  const { fetcher } = stub(
    status,
    [job],
    [{ id: 'q', question: '使用哪个指标', status: 'awaiting_user' }],
  );
  const open = vi.fn();
  const live = (branch: string, readonly: boolean) => (
    <MemoryRouter>
      <CodingLiveStrip
        key={branch}
        task={task}
        branch={branch}
        readonly={readonly}
        openCompanion={open}
      />
    </MemoryRouter>
  );
  const view = render(live('b', true));
  const box = await screen.findByRole('textbox');
  expect(box).toBeDisabled();
  expect(box).toHaveAccessibleDescription(/只读/);
  expect(button('发送答复')).toBeDisabled();
  click(/完整记录/);
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ endpoint: '/research/t?tab=experiments&branch=b&series=s' }),
  );
  view.rerender(live('b', false));
  fireEvent.change(box, { target: { value: '仅当前分支' } });
  const initial = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((url, o) => (o?.body ? new Promise(() => {}) : initial(url, o)));
  click('发送答复');
  const signal = fetcher.mock.calls.find(([, o]) => o?.body)?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  view.rerender(live('other', false));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole('textbox')).toBeNull();
  view.rerender(live('b', false));
  expect(await screen.findByRole('textbox')).toHaveValue('');
});
it('F10 停用不查委派、隐藏暂停，事件恢复启用后仅展示本分支', async () => {
  vi.useFakeTimers();
  try {
    const state = { ...status, feature_enabled: false };
    const { fetcher } = stub(state, [
      { ...job, status: 'awaiting_approval' },
      { ...job, id: 'foreign', branch_id: 'other', goal: '跨分支' },
    ]);
    render(
      <MemoryRouter>
        <CodingLiveStrip task={task} branch="b" readonly={false} openCompanion={vi.fn()} />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(fetcher).toHaveBeenCalledTimes(1);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(fetcher).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    state.feature_enabled = true;
    await act(async () => publishExperiment(job));
    expect(button('批准委派')).toBeEnabled();
    expect(screen.queryByText(/跨分支/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

const question = { id: 'q1', question: '是否保持召回率？', status: 'awaiting_user', round_no: 1 };
const proposal = { ...job, status: 'awaiting_approval' };
const finished = {
  ...job,
  status: 'completed',
  result_commit_sha: '1234567890',
  preflight_status: 'passed',
};
const chat = (branch = 'b', onRefreshTask = vi.fn()) => (
  <MemoryRouter>
    <CodingLiveStrip
      task={task}
      branch={branch}
      readonly={false}
      openCompanion={vi.fn()}
      onRefreshTask={onRefreshTask}
    />
  </MemoryRouter>
);
it('聊天卡停止编码可取消，明确确认才提交且不携带控制版本', async () => {
  const { writes } = stub(status, [job]);
  render(chat());
  await act(async () => {});
  click('停止编码');
  expect(screen.getByRole('dialog')).toHaveTextContent(/尚未交卷.*丢失.*历史榜单.*快照不受影响/);
  fireEvent.click(within(screen.getByRole('dialog')).getByText('取消'));
  expect(writes).toHaveLength(0);
  click('停止编码');
  click('确认停止编码');
  await act(async () => {});
  expect(writes).toHaveLength(1);
  expect(writes[0].body.action).toBe('cancel');
  expect(writes[0].body).not.toHaveProperty('expected_control_version');
});

it.each(['cancel', 'reject', 'discard', 'steer', 'approve', 'apply_verifier', 'submit_experiment'])(
  'P1-1 %s 仅批准和采纳送评绑定任务控制版本',
  async (action) => {
    const draft = action === 'apply_verifier';
    const row =
      action === 'cancel' || action === 'steer'
        ? job
        : action === 'approve' || action === 'reject'
          ? proposal
          : { ...finished, repo_role: draft ? 'verifier' : 'candidate' };
    const { writes } = stub(status, [row]);
    await page(draft);
    if (action === 'steer') {
      click('补充指示');
      change(/补充研究指示/, '只改一处');
    }
    click(
      (
        {
          cancel: '停止编码',
          reject: '驳回提案',
          discard: '作废本次交卷',
          steer: '发送补充指示',
          approve: '批准委派',
          apply_verifier: '采纳为本系列评测裁判',
          submit_experiment: /提交断网评测/,
        } as Record<string, string | RegExp>
      )[action],
    );
    if (action === 'cancel' || action === 'discard') {
      expect(writes).toHaveLength(0);
      const label = action === 'cancel' ? '确认停止编码' : '确认作废交卷';
      if (action === 'discard') expect(screen.getByRole('dialog')).toHaveTextContent('12345678');
      expect(button(label)).toHaveClass('button-danger');
      click(label);
    }
    await act(async () => {});
    expect(writes[0].body.action).toBe(action);
    if (['approve', 'apply_verifier', 'submit_experiment'].includes(action))
      expect(writes[0].body.expected_control_version).toBe(7);
    else expect(writes[0].body).not.toHaveProperty('expected_control_version');
  },
);
it.each(['系列', '对话', '新建'])('P1-1 %s 版本冲突立即刷新任务', async (place) => {
  const refresh = vi.fn();
  stub(status, [proposal], [], true);
  if (place === '对话') {
    render(chat('b', refresh));
    await act(async () => {});
  } else await page(false, false, refresh);
  if (place === '新建') {
    click('外部协同编写实验');
    change(/本次编码目标/, '提交');
    click('批准并启动外部编码');
  } else click('批准委派');
  await act(async () => {});
  expect(screen.getByRole('alert')).toHaveTextContent(/已变化/);
  expect(refresh).toHaveBeenCalledTimes(1);
});
it.each(['留痕', '最近心跳'])('P1-3 %s 使用中文地区格式，不受浏览器默认地区影响', async (mode) => {
  const format = vi
    .spyOn(Date.prototype, 'toLocaleString')
    .mockImplementation((locale) => (locale === 'zh-CN' ? '2026/12/24 14:00:00' : '12/24/2026 2:00 PM'));
  if (mode === '留痕') {
    stub(status, [{ ...job, status: 'discarded' }]);
    await page();
    click(/协同编码留痕/);
  } else {
    stub({ ...status, bridge: { ...bridge, online: false, last_seen_at: job.created_at } });
    await system();
  }
  expect(format).toHaveBeenCalledWith('zh-CN');
  expect(document.body).not.toHaveTextContent(/\b[AP]M\b/);
});
it.each([false, true])('P1-4 聊天单行答复与 Enter，抢答 %s', async (auto) => {
  const { writes } = stub(
    status,
    [job],
    [{ ...question, status: auto ? 'pending_auto' : 'awaiting_user' }],
  );
  render(chat());
  await act(async () => {});
  if (auto) click('亲自答复');
  const input = screen.getByRole('textbox');
  expect(input.tagName).toBe('INPUT');
  expect(input).toHaveAttribute('aria-label');
  expect(input.parentElement).toContainElement(button(auto ? '抢答回传' : '发送答复'));
  fireEvent.change(input, { target: { value: '保持' } });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(writes).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: auto });
  expect(writes[0].body.answer).toBe('保持');
});
it('P1-4 协同网格字段覆盖全局标签下边距', async () => {
  stub();
  await page();
  click('外部协同编写实验');
  const labels = screen.getByRole('dialog').querySelectorAll('label');
  expect(labels.length).toBeGreaterThanOrEqual(4);
  labels.forEach((label) => expect(label).toHaveClass('mb-0'));
});
it.each([
  ['pairing', '等待上线', '查看启动指引 ↓', 'bg-[#fef3c7]'],
  ['offline', '离线', '查看管理 ↓', 'bg-canvas'],
  ['online', '在线', '管理设置 ↓', 'bg-[#eef5f2]'],
])('P1-5 %s 摘要语义色和末尾动作链接', async (mode, label, action, color) => {
  stub({ ...status, bridge: { ...bridge, status: mode, online: mode === 'online' } });
  await system("health");
  const link = document.querySelector('a[href="/system?tab=integrations#coding-bridge"]')!;
  expect(within(link.parentElement!.parentElement!).getByText(label)).toHaveClass(color);
  expect(link.textContent).toBe(action);
  expect(link.parentElement).toHaveClass('text-muted');
});
it('P1-5 停用摘要无超链接', async () => {
  stub({ ...status, feature_enabled: false });
  await system("health");
  expect(document.querySelector('a[href="/system?tab=integrations#coding-bridge"]')).toBeNull();
});
it('P1-6 关闭补充指示销毁草稿和写错误，重开空白', async () => {
  stub(status, [job], [], true);
  await page();
  click('补充指示');
  change(/补充研究指示/, '旧指示');
  click('发送补充指示');
  await act(async () => {});
  expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(/已变化/);
  click('取消');
  expect(screen.queryByRole('alert')).toBeNull();
  click('补充指示');
  expect(screen.getByLabelText(/补充研究指示/)).toHaveValue('');
});
it('P1-6 发送成功至刷新之间不闪空答复错误', async () => {
  stub(status, [job], [question]);
  await page();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保持' } });
  click('发送答复并继续编码');
  await act(async () => {});
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(screen.queryByRole('alert')).toBeNull();
});
it('P1-6 试答升级拍板保留草稿，阶段变化移除旧写错误', async () => {
  const row = { ...job },
    q = { ...question, status: 'pending_auto' };
  stub(status, [row], [q], true);
  await page();
  click(/亲自答复/);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '尚在编辑' } });
  click(/立即以人工/);
  await act(async () => {});
  expect(screen.getByRole('alert')).toBeVisible();
  q.status = 'awaiting_user';
  row.status = 'awaiting_user_clarification';
  await act(async () => publishExperiment(row));
  expect(screen.getByRole('textbox')).toHaveValue('尚在编辑');
  expect(screen.queryByRole('alert')).toBeNull();
});
it('P1-7 仅 EXEC54 专属离线服务退出时回收编码残留键', () => {
  const source = readFileSync('e2e/multi_runtime_server.py', 'utf8').split('    finally:').at(-1)!;
  expect(source).toMatch(
    /if prefix == "exec54":[\s\S]*scan_iter\(["']ko:coding:\*["']\)[\s\S]*redis\.unlink\(key\)/,
  );
  expect(source).not.toMatch(/flushdb|flushall/i);
});
it('P1-7 连接器未退出时 finally 兜底强制终止', () => {
  const source = readFileSync('e2e/coding-bridge.spec.ts', 'utf8');
  expect(source).toMatch(/finally\s*\{[\s\S]*client\.kill\(['"]SIGKILL['"]\)/);
});
it('P2-1 未配对聊天不查系列', async () => {
  const { fetcher } = stub({ ...status, configured: false, bridge: null });
  render(chat());
  await act(async () => {});
  expect(fetcher.mock.calls.map(([u]) => u)).toEqual(['/api/coding-bridge']);
});
it('P2-1 无 key 切分支时同步隔离旧卡片，重新扫描新系列', async () => {
  const { fetcher } = stub(status, [proposal]);
  const view = render(chat());
  await act(async () => {});
  expect(button('批准委派')).toBeEnabled();
  view.rerender(chat('branch2'));
  expect(screen.queryByText('批准委派')).toBeNull();
  await act(async () => {});
  expect(fetcher.mock.calls.map(([u]) => u)).toContain(
    '/api/research-tasks/t/experiment-series?branch_id=branch2',
  );
});
it('P2-2 委派接口错误只显示一次，无系统跳转', async () => {
  const { fetcher } = stub();
  const initial = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((u, o) =>
    u.endsWith('coding-delegations')
      ? Promise.resolve(new Response(null, { status: 503 }))
      : initial(u, o),
  );
  await page();
  expect(screen.getAllByText(/暂时无法读取协同编码状态/)).toHaveLength(1);
  expect(screen.queryByText(/前往系统/)).toBeNull();
});
it('P2-3 设置一次校验全部错误并聚焦名称', async () => {
  stub();
  await system();
  click('修改设置');
  change(/连接器名称/, ' ');
  change(/单次默认超时/, '59');
  change(/澄清熔断轮数/, '0');
  change(/最大同时编码会话数/, '4');
  click('保存设置');
  const dlg = within(screen.getByRole('dialog'));
  expect(dlg.getAllByRole('alert')).toHaveLength(4);
  expect(dlg.getByLabelText(/连接器名称/)).toHaveFocus();
  for (const input of [dlg.getByRole('textbox'), ...dlg.getAllByRole('spinbutton')]) {
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription();
  }
});
it('P2-3 目标为空聚焦并关联提示', async () => {
  stub();
  await page();
  click('外部协同编写实验');
  click('批准并启动外部编码');
  const input = screen.getByLabelText(/本次编码目标/);
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input).toHaveAccessibleDescription(/填写/);
});
it('P2-4 工具适配提示和活跃委派颜色', async () => {
  stub({
    ...status,
    bridge: { ...bridge, capabilities: { agents: { codex: { available: false, version: '1.2.3' } } } },
    active_delegations: [job, { ...job, id: 'd2', status: 'awaiting_permission' }],
  });
  await system();
  expect(screen.getByText(/直连适配组件/)).toBeVisible();
  expect(screen.getByText('编码中')).toHaveClass('bg-[#eef5f2]');
  expect(screen.getByText('待确认本机动作')).toHaveClass('bg-[#fef3c7]');
});
it.each(['preparing', 'collecting'])('P2-4 聊天 %s 不提示补充指示', async (stage) => {
  stub(status, [{ ...job, status: stage }]);
  render(chat());
  await act(async () => {});
  expect(screen.getByRole('article')).not.toHaveTextContent('补充指示');
});
it('P2-5 选择历史轮次并提交父实验', async () => {
  const { writes } = stub();
  await page(false, false, vi.fn(), {
    ...series,
    leaderboard: [{ id: 'prior', iteration_no: 2, status: 'completed' }] as Detail['leaderboard'],
  });
  click('外部协同编写实验');
  fireEvent.click(screen.getByRole('combobox', { name: /基于哪轮/ }));
  fireEvent.click(screen.getByRole('option', { name: /#2/ }));
  change(/本次编码目标/, '沿用上轮');
  click('批准并启动外部编码');
  await act(async () => {});
  expect(writes[0].body.parent_experiment_id).toBe('prior');
});
it.each(['澄清', '指示'])('P2-5 %s 空提交展示关联错误', async (kind) => {
  const { writes } = stub(status, [job], kind === '澄清' ? [question] : []);
  await page();
  if (kind === '指示') click('补充指示');
  click(kind === '指示' ? '发送补充指示' : '发送答复并继续编码');
  expect(writes).toHaveLength(0);
  expect(screen.getByRole('alert')).toBeVisible();
  expect(screen.getByRole('textbox')).toHaveFocus();
  expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
});
it('P2-5 离线待批准不可批准，可驳回且有禁用说明', async () => {
  stub({ ...status, bridge: { ...bridge, online: false } }, [proposal]);
  await page();
  expect(button('批准委派')).toBeDisabled();
  expect(button('批准委派')).toHaveAccessibleDescription(/离线/);
  expect(button('驳回提案')).toBeEnabled();
});

it('UX-1 输入区保持下载审批、编码、实验、研发上下文的优先顺序', () => {
  const source = readFileSync('src/features/chat/ChatPage.tsx', 'utf8').split('composerContextSlot=')[1];
  expect(source).toMatch(
    /<DownloadApproval[\s\S]*<CodingLiveStrip[\s\S]*<ExperimentLiveStrip[\s\S]*research\.composerContextSlot/,
  );
});
it.each(['检查中', '请求失败'])('UX-2 自动迭代弹窗区分连接器%s和离线', async (mode) => {
  const { fetcher } = stub();
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((url, opts) =>
    url === '/api/coding-bridge'
      ? mode === '检查中'
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(null, { status: 503 }))
      : original(url, opts),
  );
  await page();
  click('开启有界自动迭代');
  const dialog = within(screen.getByRole('dialog'));
  const toggle = dialog.getByRole('switch');
  expect(toggle).toBeDisabled();
  expect(toggle).toHaveAccessibleDescription(
    mode === '检查中' ? '正在检查本机编码连接器状态…' : '暂时无法读取协同编码状态，请重试。',
  );
  expect(dialog.queryByText(/本机编码连接器暂不可用/)).toBeNull();
  expect(dialog.queryByRole('link', { name: /前往系统/ })).toBeNull();
});
it.each([true, false])('UX-3 目标与空校验文案对应裁判或候选，草稿 %s', async (draft) => {
  stub();
  await page(draft);
  click(draft ? '外部协同编写裁判' : '外部协同编写实验');
  const wording = draft ? '本次裁判编写目标与验收要求' : '本次编码目标与研究假设';
  const target = screen.getByLabelText(wording + '（支持 Ctrl+Enter 提交）');
  click('批准并启动外部编码');
  expect(target).toHaveAccessibleDescription('请填写' + wording + '（1 至 6000 字）。');
});
function chatSeries(phase = 'locked') {
  const current = { ...series, status: phase, verifier_commit_sha: null as string | null };
  const result = {
    ...finished,
    repo_role: phase === 'draft' ? 'verifier' : 'candidate',
    result_summary: '增加召回率统计',
    applied_experiment_id: null as string | null,
  };
  const rows = [result];
  const { fetcher, writes } = stub(status, rows);
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((url, opts) =>
    url.includes('/experiment-series?')
      ? Promise.resolve(Response.json([current]))
      : original(url, opts),
  );
  return { current, result, rows, writes, fetcher };
}
it.each(['draft', 'locked'])(
  'UX-3 %s 最新合格交卷只展示短摘要与原系列跳转，处理后随事件消失',
  async (phase) => {
    const { current, result, writes } = chatSeries(phase);
    const open = vi.fn();
    render(
      <MemoryRouter>
        <CodingLiveStrip task={task} branch="b" readonly={false} openCompanion={open} />
      </MemoryRouter>,
    );
    await act(async () => {});
    const judge = phase === 'draft';
    const card = screen.getByRole('article', {
      name: judge ? '外部编码 · 待采纳裁判' : '外部编码 · 待提交评测',
    });
    expect(card).toHaveTextContent('12345678');
    expect(card).not.toHaveTextContent('1234567890');
    expect(card).toHaveTextContent('增加召回率统计');
    expect(within(card).getAllByRole('button')).toHaveLength(1);
    click(judge ? '前往实验页采纳 ↗' : '前往实验页提交评测 ↗');
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/research/t?tab=experiments&branch=b&series=s' }),
    );
    expect(writes).toHaveLength(0);
    if (judge) current.verifier_commit_sha = result.result_commit_sha;
    else result.applied_experiment_id = 'exp';
    await act(async () =>
      publishExperiment({ ...job, status: judge ? 'apply_verifier' : 'submit_experiment' }),
    );
    expect(screen.queryByRole('article')).toBeNull();
  },
);
it.each(['采纳', '锁定', '归档', '作废', '送评', '新委派失败'])(
  'UX-3 丢失事件时下次轮询清除交卷提示，%s',
  async (action) => {
    vi.useFakeTimers();
    try {
      const { current, result, rows } = chatSeries(
        ['采纳', '锁定'].includes(action) ? 'draft' : 'locked',
      );
      render(chat());
      await act(async () => {});
      expect(screen.getByRole('article')).toHaveTextContent(/待采纳裁判|待提交评测/);
      if (action === '采纳') current.verifier_commit_sha = result.result_commit_sha;
      if (action === '锁定') current.status = 'locked';
      if (action === '归档') current.status = 'archived';
      if (action === '作废') result.status = 'discarded';
      if (action === '送评') result.applied_experiment_id = 'exp';
      if (action === '新委派失败') rows.unshift({ ...result, id: 'new', status: 'failed' });
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(screen.queryByRole('article')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);
it('UX-3 编码结束时即使没有事件也能从在途过渡到待送评，切分支清空', async () => {
  vi.useFakeTimers();
  try {
    const { result } = chatSeries();
    result.status = 'collecting';
    const view = render(chat());
    await act(async () => {});
    expect(screen.getByRole('article')).toHaveTextContent(/收卷/);
    result.status = 'completed';
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole('article')).toHaveTextContent(/待提交评测/);
    view.rerender(chat('branch2'));
    expect(screen.queryByRole('article')).toBeNull();
    await act(async () => {});
    expect(screen.queryByRole('article')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
it('UX-3 不回退到旧交卷，不展示准入失败和阶段不匹配的结果', async () => {
  const { result, rows } = chatSeries();
  rows.push({ ...result, id: 'old' });
  result.preflight_status = 'rejected';
  render(chat());
  await act(async () => {});
  expect(screen.queryByRole('article')).toBeNull();
  result.preflight_status = 'passed';
  result.repo_role = 'verifier';
  await act(async () => publishExperiment(job));
  expect(screen.queryByRole('article')).toBeNull();
});
it('UX-3 多系列时待批与运行中的卡片排在已交卷之前', async () => {
  const { fetcher } = stub();
  const original = fetcher.getMockImplementation()!;
  const running = { ...job, id: 'run', series_id: 'run' };
  const jobs = [finished, running, { ...proposal, id: 'proposal', series_id: 'proposal' }];
  fetcher.mockImplementation(async (url, opts) => {
    if (url.includes('/experiment-series?'))
      return Response.json(jobs.map((d) => ({ ...series, id: d.series_id })));
    if (url.endsWith('/coding-delegations'))
      return Response.json({
        items: jobs.filter((d) => url.includes('/' + d.series_id + '/coding-delegations')),
      });
    if (url.endsWith('/coding-delegations/run'))
      return Response.json({ delegation: running, clarifications: [] });
    return original(url, opts);
  });
  render(chat());
  await act(async () => {});
  expect(screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'))).toEqual([
    '待批准外部编码',
    '外部编码中',
    '外部编码 · 待提交评测',
  ]);
});
