import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { useLayoutEffect, useRef } from 'react';
import { useScopedCommand } from './autopilotApi';
import { TurnView } from '../chat/thread/TurnView';
import type { ThreadItem } from '../chat/thread/threadStore';
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation } from 'react-router-dom';
import { WorkspaceContext } from '../../shared/state/workspace';
import { DraftStore, emptyDraft, normalizeDraft } from '../chat/drafts/store';
import { dispatchSubmission, reconcileSubmission } from '../chat/drafts/submission';
import { ChatPage } from '../chat/ChatPage';
import { testTurn, testSnapshot } from '../chat/thread/testSnapshot';
import { DefaultPrompts } from './ResearchFocus';
import { ResearchPage } from './ResearchPage';
import { ResearchFixedDocuments } from './ResearchDocuments';
import { EmbeddedResearchDeliveries } from './ResearchDeliveries';
import { SeriesDetail } from './ExperimentSeries';
import type { Detail } from './experimentApi';
import type { ResearchTask } from './api';
import { toolLabel } from '../../shared/toolLabels';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});
const task = {
  id: 't',
  title: '证据研究',
  home_conversation_id: 'c',
  main_branch_id: 'b',
  write_branch_id: 'b',
  status: 'open',
  control_version: 4,
  head: {
    id: 'r',
    number: 1,
    branch_id: 'b',
    state: { phase: 'exploration', brief: {}, material_refs: [], plan_status: 'planning' },
  },
} as unknown as ResearchTask;
const proposal = {
  question: '审阅研究计划',
  goal: '核对延迟',
  scope: '仅离线',
  constraints: '固定基线',
  acceptance_criteria: '提供可追溯样本',
  plan_md: '# 核对计划',
  required_nodes: [{ question: '怎样复现延迟？', criteria: '提交原始读数' }],
  optional_nodes: [{ question: '分区误差有多大？', criteria: '分组对比', parent_index: 0 }],
  human_redlines: ['授权数据前征求同意'],
  expected_capabilities: ['technical_research'],
  is_revision: false,
};
const baseView = {
  plan_status: 'planning',
  plan_version: 0,
  plan_md_present: false,
  plan_meta: {},
  required_progress: { done: 2, total: 4, blocked: 1 },
  active_session: null,
  recent_evaluations: [],
  feature_enabled: true,
};
const settings = {
  revision: 3,
  checkpoint_profile: 'standard',
  checkpoint_steps_map: { standard: 200, extended: 500, off: null },
  hard_step_cap: 1000,
  max_eval_rejections: 2,
  default_auto_external_coding: false,
  default_external_agent: 'codex',
  verifier_precheck_enabled: true,
};
const series = {
  id: 's',
  title: '对比实验',
  branch_id: 'b',
  status: 'draft',
  target_node_id: 'n',
  verifier_script: 'pass',
  verifier_sha256: 'h',
  run_counts: {},
  asset_mounts: [],
  input_manifest: [],
  leaderboard: [],
  auto_loop_config: {},
  metric_spec: { constraints: [] },
} as unknown as Detail;
const evaluation = {
  id: 'e',
  round_no: 2,
  plan_version: 1,
  status: 'rejected',
  evaluator_run_id: 'rr',
  delivery_id: null,
  verdict_json: {
    summary: '仍缺一组观测',
    criteria_checks: [{ criterion: '时延控制', passed: false, evidence: '缺对照' }],
    missing_items: ['时延对照'],
  },
};
const session = (status: string, items: object[] = []) => ({
  id: 'ss',
  status,
  revision: 7,
  checkpoint_profile: 'standard',
  current_run_id: 'root',
  pending_decisions: items,
  waiting_async_refs: [],
  async_ledger: [],
  total_model_steps: 12345,
  steps_since_checkpoint: 6789,
});
type RouteFixture = {
  newer?: string;
  resolving?: Promise<Response>;
  view?: object;
  q?: boolean;
  revision?: boolean;
  paused?: boolean;
  rejectSteer?: boolean;
  takeover?: boolean;
  history?: unknown[];
  settingsConflict?: boolean;
  taskData?: ResearchTask;
  deliveryRows?: object[];
  settingsReply?: Promise<Response>;
};
function setup(opts: RouteFixture = {}) {
  const calls: { url: string; body: Record<string, unknown>; signal?: AbortSignal | null }[] = [];
  const ns = crypto.randomUUID();
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, body, signal: init.signal });
    if (url === '/api/client-state') return Response.json({ namespace: ns, contract_version: 1 });
    if (url.endsWith('/snapshot'))
      return Response.json(
        testSnapshot('c', {
          newer_cursor: opts.newer ?? null,
          turns: [
            testTurn({
              id: 'root',
              status: opts.paused ? 'paused' : 'waiting_input',
              generation: 3,
            }),
          ],
          active_turn_id: 'root',
          active_question: opts.q
            ? {
                id: 'q',
                kind: 'research_plan',
                run_id: 'root',
                revision: 2,
                request: { ...proposal, is_revision: opts.revision ?? false },
              }
            : null,
        }),
      );
    if (url.endsWith('/research-task') || url === '/api/research-tasks/t')
      return Response.json(opts.taskData ?? task);
    if (url.includes('/deliveries')) return Response.json({ items: opts.deliveryRows ?? [] });
    if (url.includes('/autopilot')) {
      if (url.endsWith('/resolve') && opts.resolving) return opts.resolving;
      if (opts.takeover && body.action === 'start')
        return Response.json(
          { code: 'auto_loop_active', detail: '已有单系列自动迭代' },
          { status: 409 },
        );
      return Response.json({ ...baseView, ...opts.view });
    }
    if (url.endsWith('/steer'))
      return opts.rejectSteer
        ? Response.json({ detail: '版本变化' }, { status: 409 })
        : Response.json({ run_id: 'root' });
    if (url.endsWith('/answer'))
      return Response.json({
        id: 'q',
        run_id: 'root',
        root_id: 'root',
        kind: 'research_plan',
        revision: 3,
        status: 'answered',
        request: { ...proposal, is_revision: opts.revision ?? false },
        answer: { choice: body.choice, feedback: '', plan_version: 2 },
      });
    if (url.includes('/evaluations')) return Response.json(opts.history ?? []);
    if (url.includes('/research-execution/settings')) {
      if (init.method === 'PATCH' && opts.settingsReply) return opts.settingsReply;
      if (opts.settingsConflict && init.method === 'PATCH')
        return Response.json(
          { code: 'revision_conflict', detail: '设置版本已变化' },
          { status: 409 },
        );
      return Response.json(settings);
    }
    if (url.includes('/research-methods/settings'))
      return Response.json({
        revision: 1,
        methods: {
          exploration: '甲',
          investigation: '乙',
          validation: '丙',
          synthesis: '丁',
          common: '戊',
        },
        defaults: {},
      });
    if (url.includes('runtime-profiles')) return Response.json({ profiles: [] });
    if (url.includes('/coding-bridge/status'))
      return Response.json({ feature_enabled: false, active_delegations: [] });
    return Response.json(url.endsWith('/collections') ? [] : { items: [], next_cursor: null });
  };
  vi.stubGlobal('fetch', fetcher);
  return calls;
}
function chat() {
  return render(
    <MemoryRouter initialEntries={['/chat/c']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const input = () => screen.getByRole('textbox', { name: '发送给研发助手的消息' });

it.each([undefined, 'skip'] as const)(
  'F01 冻结研发计划模式与思考、知识范围一起重试：%s',
  async (mode) => {
    const store = new DraftStore(crypto.randomUUID());
    let row = await store.open({ conversationId: 'c' });
    row = await store.save(
      row.scope,
      normalizeDraft({
        ...emptyDraft(),
        content: '查证',
        researchMode: true,
        researchPlanMode: mode,
        reasoning: 'high',
        ragScope: 'collections',
        collectionIds: ['kb'],
      }),
    );
    row = await store.prepare(row.scope, row.revision, 'research', '', undefined, undefined, 4);
    const post = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('丢失响应'))
      .mockResolvedValue({ id: 't' });
    await dispatchSubmission(store, row.scope, true, { get: vi.fn(), post });
    await store.save(
      row.scope,
      normalizeDraft({ ...row.data, researchPlanMode: mode ? 'plan' : 'skip' }),
    );
    const reopened = new DraftStore(store.namespace);
    const receipt = vi.fn().mockResolvedValue({ state: 'not_accepted' });
    expect(
      (await reconcileSubmission(reopened, row.scope, { get: receipt, post })).pending?.state,
    ).toBe('not_accepted');
    await dispatchSubmission(reopened, row.scope, false, { get: receipt, post });
    expect(receipt).toHaveBeenCalledWith(
      expect.stringContaining('/research-task/start-receipt?operation_id='),
    );
    expect(post.mock.calls[0][1]).toMatchObject({
      plan_mode: mode ?? 'plan',
      reasoning_effort: 'high',
      collection_ids: ['kb'],
    });
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
    expect(normalizeDraft({ researchPlanMode: 'unknown' })).not.toHaveProperty('researchPlanMode');
  },
);
it('F02 勘察期跳过由分支控制处理', async () => {
  const calls = setup();
  chat();
  fireEvent.click(await screen.findByRole('button', { name: '跳过计划' }));
  await waitFor(() =>
    expect(calls.some((x) => x.body.action === 'skip_plan' && x.body.branch_id === 'b')).toBe(true),
  );
});
it.each([false, true])(
  'F02/F03 提案在对话流、批准条与可直接聊改的输入框并存，修订=%s',
  async (revision) => {
    const calls = setup({ q: true, revision });
    chat();
    const card = await screen.findByRole('region', {
      name: revision ? '计划变更提案' : '研究计划提案',
    });
    expect(card.closest('.conversation')).not.toBeNull();
    expect(card).toHaveTextContent('核对延迟');
    expect(card).toHaveTextContent('分区误差有多大');
    fireEvent.click(within(card).getByRole('button', { name: /查看 PLAN.md 全文/ }));
    expect(
      within(card).getByRole('heading', { name: '核对计划' }).closest('.markdown'),
    ).not.toBeNull();
    expect(card.querySelector('pre')).toBeNull();
    expect(input().closest('.composer-tray')).not.toBeNull();
    expect(
      screen.getAllByRole('button', { name: revision ? '保留原计划' : '跳过计划' }),
    ).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: '批准并开启持续推进' }));
    await waitFor(() =>
      expect(calls.find((x) => x.url.endsWith('/q/answer'))?.body).toMatchObject({
        choice: 'approve_autopilot',
        expected_revision: 2,
        operation_id: expect.any(String),
      }),
    );
  },
);
it.each([false, true])(
  'F03 修改意见走原运行的 steer，失败保稿且组合输入不误发，暂停=%s',
  async (paused) => {
    const calls = setup({ q: true, paused, rejectSteer: true });
    chat();
    await screen.findByRole('region', { name: '研究计划提案' });
    await waitFor(() => expect(input()).toBeEnabled());
    fireEvent.change(input(), { target: { value: '请保留负样本' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229, isComposing: true });
    expect(calls.some((x) => x.url.endsWith('/steer'))).toBe(false);
    await waitFor(() => expect(button('发送修改意见')).toBeEnabled());
    fireEvent.click(button('发送修改意见'));
    await waitFor(() =>
      expect(calls.find((x) => x.url.endsWith('/steer'))?.body).toMatchObject({
        content: '请保留负样本',
        expected_generation: 3,
        resume: paused,
        request_key: expect.any(String),
      }),
    );
    expect(input()).toHaveValue('请保留负样本');
  },
);
it('F03 停用持续推进时只有逐轮批准主操作', async () => {
  setup({ q: true, view: { feature_enabled: false } });
  chat();
  expect(await screen.findByText(/持续推进已停用/)).toBeVisible();
  expect(button('批准，逐轮协作')).not.toHaveClass('button-secondary');
  expect(screen.queryByRole('button', { name: '批准并开启持续推进' })).toBeNull();
});
it.each([
  ['running', '推进中'],
  ['waiting_async', '等待实验与编码'],
  ['evaluating', '验收复核中'],
  ['checkpoint_paused', '检查点暂停'],
  ['blocked_user', '受阻待拍板'],
  ['interrupted', '异常中断'],
])('F04/F05 实况 %s 可见且不公布计数器', async (status, label) => {
  setup({ view: { plan_status: 'approved', active_session: session(status) } });
  chat();
  const lip = await screen.findByRole('region', { name: '当前研发任务' });
  await waitFor(() => expect(lip).toHaveTextContent(label));
  expect(lip).toHaveTextContent(/必答\s*2\s*\/\s*4/);
  expect(document.body).not.toHaveTextContent(/12345|6789/);
  if (['checkpoint_paused', 'blocked_user', 'interrupted'].includes(status)) {
    const summary = screen.getByRole('region', { name: '待你拍板汇总卡' });
    expect(summary.parentElement).toBe(document.querySelector('.conversation'));
    const bar = screen.getByRole('region', { name: '持续推进续跑操作' });
    expect(bar.parentElement).toBe(document.querySelector('.composer-tray')?.parentElement);
    expect(bar).toHaveTextContent('全部已处理，可继续推进');
    expect(input()).toBeVisible();
  }
});
it('F04 只在真实业务 409 后请求用户确认接管', async () => {
  const calls = setup({ view: { plan_status: 'approved' }, takeover: true });
  chat();
  fireEvent.click(await screen.findByRole('button', { name: '开启持续推进' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('由持续推进统一接管');
  fireEvent.click(within(dialog).getByRole('button', { name: /确认接管/ }));
  await waitFor(() =>
    expect(calls.filter((x) => x.body.action).map((x) => x.body.action)).toEqual([
      'start',
      'takeover_auto_loop',
    ]),
  );
});
it('F05 外部项只回原入口，就地项按节点显示操作并可携建议意见消项', async () => {
  const items = [
    'download',
    'lock_verifier',
    'coding',
    'experiment_unknown',
    'other',
    'missing_private_data',
  ].map((category, i) => ({
    id: 'id' + i,
    category,
    title: '拍板事项' + i,
    node_id: i === 5 ? 'nn' : null,
    ref_id: 'ref' + i,
    suggested_options: ['采用留出样本'],
  }));
  const calls = setup({
    view: { plan_status: 'approved', active_session: session('blocked_user', items) },
  });
  chat();
  const panel = await screen.findByRole('region', { name: '待你拍板汇总卡' });
  const articles = within(panel).getAllByRole('article');
  expect(articles).toHaveLength(6);
  for (const a of articles.slice(0, 4))
    expect(within(a).queryByRole('button', { name: '标记已解决' })).toBeNull();
  expect(within(articles[4]).queryByRole('button', { name: '降为可选支线' })).toBeNull();
  expect(within(articles[5]).getByRole('button', { name: '确认为客观受阻边界' })).toBeVisible();
  fireEvent.click(within(articles[5]).getByRole('button', { name: '采用留出样本' }));
  fireEvent.click(within(articles[5]).getByRole('button', { name: '忽略关闭' }));
  await waitFor(() =>
    expect(calls.find((x) => x.url.endsWith('/id5/resolve'))?.body).toMatchObject({
      resolution: 'dismiss',
      expected_revision: 7,
      note: '采用留出样本',
    }),
  );
});
it('F07 双分区设置独立保存，不提交阶段提示词', async () => {
  const calls = setup();
  render(<DefaultPrompts />);
  fireEvent.click(button('研发全局设置'));
  fireEvent.click(button('长程推进偏好'));
  fireEvent.click(await screen.findByRole('button', { name: '3 次' }));
  fireEvent.click(button('保存推进偏好'));
  await waitFor(() =>
    expect(calls.find((x) => x.body.expected_revision)?.body).toMatchObject({
      expected_revision: 3,
      max_eval_rejections: 3,
    }),
  );
  expect(calls.some((x) => x.body.methods)).toBe(false);
});
it.each(['planning', 'approved'])('F08 PLAN.md %s 编辑保护与上限', (status) => {
  const t = {
    ...task,
    head: {
      ...task.head,
      state: { ...task.head.state, plan_status: status, plan_md: '已有考纲', plan_version: 1 },
    },
  };
  render(
    <MemoryRouter>
      <ResearchFixedDocuments task={t} onChanged={vi.fn()} onRefresh={vi.fn()} />
    </MemoryRouter>,
  );
  fireEvent.click(button('PLAN.md'));
  const edit = button('编辑研究计划');
  if (status === 'planning') {
    expect(edit).toBeDisabled();
    expect(edit).toHaveAccessibleDescription(/计划/);
  } else {
    fireEvent.click(edit);
    const text = screen.getByRole('textbox', { name: 'Markdown 正文' });
    expect(text).toHaveAttribute('maxlength', '12000');
    fireEvent.change(text, { target: { value: ' ' } });
    expect(button('保存文档修订')).toBeDisabled();
  }
});
it.each([
  ['', '未预审'],
  ['low', '低风险'],
  ['medium', '中风险'],
  ['high', '高风险'],
  ['stale', '已过期'],
  ['skipped_offline', '离线'],
  ['disabled', '已关闭'],
  ['failed', '失败'],
])('F09 科学性预审 %s 与同态锁定说明，绝不阻断人工锁定', async (state, label) => {
  setup();
  const check = state
    ? {
        status: ['failed', 'disabled', 'skipped_offline'].includes(state) ? state : 'completed',
        verifier_sha256: state === 'stale' ? 'old' : 'h',
        risk_level: state,
        summary: '预审依据',
        findings: ['留出数据不足'],
      }
    : null;
  render(
    <MemoryRouter>
      <SeriesDetail
        version={0}
        series={{ ...series, verifier_precheck: check } as Detail}
        task={task}
        branchArchived={false}
        taskReadonly={false}
        unavailable=""
        open={vi.fn()}
        refresh={vi.fn()}
        choose={vi.fn()}
      />
    </MemoryRouter>,
  );
  const box = await screen.findByRole('region', { name: '锁裁判前科学性预审' });
  expect(box).toHaveTextContent(label);
  const lock = button('锁定评测裁判');
  expect(lock).toBeEnabled();
  fireEvent.click(lock);
  expect(screen.getByRole('dialog')).toHaveTextContent(label);
});
it('F10 已锁系列在分支推进时保留研究地图并阻止双重指挥', async () => {
  setup({ view: { active_session: session('evaluating') } });
  render(
    <MemoryRouter>
      <SeriesDetail
        version={0}
        series={{ ...series, status: 'locked' }}
        task={task}
        branchArchived={false}
        taskReadonly={false}
        unavailable=""
        open={vi.fn()}
        refresh={vi.fn()}
        choose={vi.fn()}
      />
    </MemoryRouter>,
  );
  await waitFor(() => expect(button('开启有界自动迭代')).toHaveAccessibleDescription(/持续推进/));
  expect(button('开启有界自动迭代')).toBeDisabled();
  expect(screen.getByRole('link', { name: /前往研究地图节点/ })).toBeVisible();
});
it('F10 实验详情不得用另一分支或残留明细取得推进控制权', async () => {
  const calls = setup();
  render(
    <MemoryRouter>
      <SeriesDetail
        task={{ ...task, viewed_branch_id: 'elsewhere' }}
        version={0}
        series={{ ...series, status: 'locked' }}
        branchArchived={false}
        taskReadonly={false}
        unavailable=""
        open={vi.fn()}
        refresh={vi.fn()}
        choose={vi.fn()}
      />
    </MemoryRouter>,
  );
  const start = button('开启有界自动迭代');
  await waitFor(() => expect(start).toHaveAccessibleDescription(/分支/));
  expect(start).toBeDisabled();
  expect(calls.some((c) => c.url.includes('/autopilot'))).toBe(false);
});
it('F11 无交付的分支仍可查阅打回历史及依据', async () => {
  setup({ history: [evaluation] });
  render(
    <MemoryRouter>
      <EmbeddedResearchDeliveries task={task} branchId="b" onChanged={vi.fn()} />
    </MemoryRouter>,
  );
  const hist = await screen.findByRole('region', { name: '本分支独立验收评审历史' });
  expect(hist).toHaveTextContent('仍缺一组观测');
  expect(within(hist).getByRole('link', { name: /查证/ })).toHaveAttribute('href', '/runs/rr');
});
it('F07 设置处于版本冲突时须刷新后才允许再保存；不写方法模板', async () => {
  const calls = setup({ settingsConflict: true });
  render(<DefaultPrompts />);
  fireEvent.click(button('研发全局设置'));
  fireEvent.click(button('长程推进偏好'));
  fireEvent.click(await screen.findByRole('button', { name: '3 次' }));
  fireEvent.click(button('保存推进偏好'));
  const refresh = await screen.findByRole('button', { name: '刷新最新版本' });
  expect(button('保存推进偏好')).toBeDisabled();
  fireEvent.click(refresh);
  await waitFor(() => expect(button('保存推进偏好')).toBeEnabled());
  expect(button('2 次')).toHaveAttribute('aria-pressed', 'true');
  expect(calls.filter((c) => c.body.operation_id)).toHaveLength(1);
});
it('F09 无结果先非强制；离线结果仍可强制重审，重复点击不重复提交', async () => {
  const { VerifierPrecheck } = await import('./VerifierPrecheck');
  const writes: { force: boolean; operation_id: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    writes.push(JSON.parse(String(init.body)));
    return Response.json({
      status: 'skipped_offline',
      risk_level: 'unknown',
      checked_at: '2026-01-02',
      verifier_sha256: 'h',
      summary: '离线跳过',
      findings: [],
    });
  });
  render(<VerifierPrecheck task="t" series={series as Detail} disabled="" onChecked={vi.fn()} />);
  fireEvent.click(button('运行科学性预审'));
  const again = await screen.findByRole('button', { name: '重新预审' });
  fireEvent.click(again);
  fireEvent.click(again);
  await waitFor(() => expect(writes.map((w) => w.force)).toEqual([false, true]));
  expect(new Set(writes.map((w) => w.operation_id)).size).toBe(2);
});
it('F11 旧成果无评审时不展示空摘要', async () => {
  const calls = setup();
  const { EvaluationHistory } = await import('./EvaluationHistory');
  render(
    <MemoryRouter>
      <EvaluationHistory task="t" branch="b" delivery="old" />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls.some((c) => c.url.includes('delivery_id=old'))).toBe(true));
  expect(screen.queryByRole('region', { name: '独立验收评审核验摘要' })).toBeNull();
});
it('F12 新工具都显示直白中文', () => {
  expect(
    ['submit_research_plan', 'propose_research_knowledge_draft', 'record_autopilot_blocker'].map(
      (x) => toolLabel(x),
    ),
  ).toEqual(['提交研究计划提案', '提交待审知识草稿', '登记推进待拍板项']);
});

it('F06 现有会话事件通道派发分支推进更新，独立工作台不另开连接', async () => {
  const { useExperimentStream } = await import('./experimentApi');
  const streams: EventTarget[] = [];
  class Source extends EventTarget {
    constructor() {
      super();
      streams.push(this);
    }
    close() {}
  }
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', async () => Response.json({ event_cursor: 4 }));
  const listener = vi.fn();
  window.addEventListener('workbench:autopilot', listener);
  function Stream() {
    useExperimentStream('c');
    return null;
  }
  try {
    render(<Stream />);
    await waitFor(() => expect(streams).toHaveLength(1));
    const data = {
      task_id: 't',
      branch_id: 'b',
      session_id: 's',
      status: 'blocked_user',
      revision: 9,
    };
    streams[0].dispatchEvent(
      new MessageEvent('conversation', {
        data: JSON.stringify({ kind: 'research_autopilot_updated', data }),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].detail).toEqual(data);
    expect(streams).toHaveLength(1);
  } finally {
    window.removeEventListener('workbench:autopilot', listener);
  }
});

function stagePause(
  view: Record<string, unknown>,
  next: ReturnType<typeof session> & { segment_index: number },
) {
  view.active_session = next;
  act(() =>
    window.dispatchEvent(
      new CustomEvent('workbench:autopilot', {
        detail: {
          task_id: 't',
          branch_id: 'b',
          session_id: 'ss',
          status: next.status,
          revision: next.revision,
        },
      }),
    ),
  );
}

it('R1 A1 同一会话再次停顿时不能保留上次选择与未发送指引', async () => {
  const items = [{ id: 'same', title: '采样', category: 'other', suggested_options: ['随机'] }];
  const view = {
    plan_status: 'approved',
    active_session: { ...session('checkpoint_paused', items), segment_index: 1 },
  };
  setup({ view });
  chat();
  const panel = await screen.findByRole('region', { name: '待你拍板汇总卡' });
  fireEvent.change(screen.getByRole('textbox', { name: '补充续跑指引' }), {
    target: { value: '旧指引不要带入' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: '随机' }));
  expect(button('随机')).toHaveAttribute('aria-pressed', 'true');
  stagePause(view, { ...session('running'), segment_index: 2, revision: 8 });
  await waitFor(() => expect(screen.queryByRole('region', { name: '待你拍板汇总卡' })).toBeNull());
  stagePause(view, { ...session('checkpoint_paused', items), segment_index: 2, revision: 9 });
  const reopened = await screen.findByRole('region', { name: '待你拍板汇总卡' });
  expect(within(reopened).getByRole('button', { name: '随机' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(screen.getByRole('textbox', { name: '补充续跑指引' })).toHaveValue('');
});

it('R1 A1 续跑提交成功即清空指引，迟到状态不会误带旧指导', async () => {
  const calls = setup({
    view: { plan_status: 'approved', active_session: session('checkpoint_paused') },
  });
  chat();
  const field = await screen.findByRole('textbox', { name: '补充续跑指引' });
  fireEvent.change(field, { target: { value: '本次只核查数据' } });
  fireEvent.click(button('继续推进'));
  await waitFor(() =>
    expect(
      calls.some((c) => c.body.action === 'resume' && c.body.guidance === '本次只核查数据'),
    ).toBe(true),
  );
  await waitFor(() => expect(field).toHaveValue(''));
  fireEvent.click(button('继续推进'));
  await waitFor(() => expect(calls.filter((c) => c.body.action === 'resume')).toHaveLength(2));
  expect(calls.filter((c) => c.body.action === 'resume')[1].body).not.toHaveProperty('guidance');
});

it('R1 A1 P2 未开放的任务不能通过计划卡恢复写权限', async () => {
  setup({ q: true, taskData: { ...task, status: 'paused' } });
  chat();
  const approve = await screen.findByRole('button', { name: '批准并开启持续推进' });
  expect(approve).toBeDisabled();
  expect(button('批准，逐轮协作')).toBeDisabled();
});

const timedEval = (
  id: string,
  day: number,
  delivery_id: string | null,
  plan_version: number,
  status: string,
  summary: string,
) => ({
  ...evaluation,
  id,
  delivery_id,
  plan_version,
  status,
  created_at: '2026-01-' + String(day).padStart(2, '0') + 'T10:00:00Z',
  verdict_json: { summary },
});
const historicDelivery = {
  id: 'past',
  status: 'accepted',
  drain_state: 'settled',
  branch_id: 'b',
  branch_name: 'main',
  source_revision_id: 'r',
  submit_run_id: 'root',
  created_at: '2026-01-03T10:00:00Z',
  content: {
    title: '历史交付报告',
    diagnosis: '旧报告正文',
    recommendations: '继续核查',
    limitations: '仅固定材料',
    materials: [],
  },
  evidence: [],
  blockers: [],
};

it('R1 B1 历史交付仍可选读，同时显示新一轮没有交付身份的评审', async () => {
  setup({
    deliveryRows: [historicDelivery],
    history: [
      timedEval('new', 5, null, 2, 'rejected', '新一轮待补充证据'),
      timedEval('prev', 3, 'past', 1, 'passed', '旧验收通过'),
    ],
  });
  render(
    <MemoryRouter>
      <EmbeddedResearchDeliveries task={task} branchId="b" onChanged={vi.fn()} />
    </MemoryRouter>,
  );
  const current = await screen.findByRole('region', { name: '本分支独立验收评审历史' });
  expect(current).toHaveTextContent('新一轮待补充证据');
  const old = await screen.findByText('历史交付报告');
  expect(current.compareDocumentPosition(old) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(current).not.toHaveTextContent('旧验收通过');
});

it('R1 B1 交付评审回溯跨 PLAN.md 版本但止于上次交付且不得串入后续打回', async () => {
  const { EvaluationHistory } = await import('./EvaluationHistory');
  setup({
    history: [
      timedEval('later', 9, null, 3, 'rejected', '下一次缺口'),
      timedEval('last', 8, 'current', 2, 'passed', '本次通过'),
      timedEval('rejected2', 7, null, 2, 'rejected', '修订后缺口'),
      timedEval('rejected1', 5, null, 1, 'rejected', '修订前缺口'),
      timedEval('prev', 4, 'past', 1, 'passed', '上次已交付'),
      timedEval('tooOld', 2, null, 1, 'rejected', '前一交付前的缺口'),
    ],
  });
  render(
    <MemoryRouter>
      <EvaluationHistory task="t" branch="b" delivery="current" />
    </MemoryRouter>,
  );
  await screen.findByText('本次通过');
  fireEvent.click(button('展开逐条核验'));
  fireEvent.click(await screen.findByRole('button', { name: '查看历史打回记录（2 轮）' }));
  expect(screen.getByText('修订前缺口')).toBeVisible();
  expect(screen.getByText('修订后缺口')).toBeVisible();
  expect(screen.queryByText('前一交付前的缺口')).toBeNull();
  expect(screen.queryByText('下一次缺口')).toBeNull();
});

it('R1 B2 409 提示在重新读取最新偏好后消失', async () => {
  setup({ settingsConflict: true });
  render(<DefaultPrompts />);
  fireEvent.click(button('研发全局设置'));
  fireEvent.click(button('长程推进偏好'));
  fireEvent.click(await screen.findByRole('button', { name: '3 次' }));
  fireEvent.click(button('保存推进偏好'));
  const refresh = await screen.findByRole('button', { name: '刷新最新版本' });
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.click(refresh);
  await waitFor(() => expect(button('保存推进偏好')).toBeEnabled());
  expect(screen.queryByRole('alert')).toBeNull();
});

it('R1 B2 保存推进偏好时锁关闭、取消、标签、Escape，直到响应', async () => {
  let settle!: (r: Response) => void;
  const pending = new Promise<Response>((r) => (settle = r));
  setup({ settingsReply: pending });
  render(<DefaultPrompts />);
  fireEvent.click(button('研发全局设置'));
  fireEvent.click(button('长程推进偏好'));
  await screen.findByRole('button', { name: '3 次' });
  fireEvent.click(button('保存推进偏好'));
  const dialog = screen.getByRole('dialog');
  try {
    expect(button('取消')).toBeDisabled();
    expect(button('关闭研发全局设置')).toBeDisabled();
    expect(button('默认阶段提示词')).toBeDisabled();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(dialog).toBeInTheDocument();
  } finally {
    await act(async () => settle(Response.json(settings)));
  }
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it.each([
  ['revision_pending', 1, '旧考纲', 'PLAN.md v1（修订待批）', true],
  ['skipped', 2, '人工新考纲', 'PLAN.md v2', false],
  ['legacy', 0, '', '尚未创建（可手动补写）', false],
  ['skipped', 0, '', '已跳过计划（可手动补写）', false],
] as const)(
  'R1 B3 %s v%s 工作台与固定文档统一且不泄漏 v0',
  async (status, ver, md, label, locked) => {
    const t = {
      ...task,
      head: {
        ...task.head,
        state: {
          ...task.head.state,
          plan_status: status,
          plan_md: md,
          plan_version: ver,
          brief: {
            goal: '查证',
            scope: '',
            constraints: '',
            acceptance_criteria: '',
            next_action: '',
            blockers: '',
            key_decisions: '',
          },
        },
      },
    };
    setup({
      taskData: t,
      view: {
        plan_status: status,
        plan_version: ver,
        plan_md_present: !!md,
        active_session: status === 'revision_pending' ? session('running') : null,
      },
    });
    render(
      <MemoryRouter initialEntries={['/research/t?tab=brief&doc=plan_md']}>
        <Routes>
          <Route path="/research/:taskId" element={<ResearchPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const doc = await screen.findByRole('region', { name: '研发固定文档' });
    expect(doc).toHaveTextContent(label);
    expect(await screen.findByText('计划基线：' + label)).toBeVisible();
    const edit = within(doc).getByRole('button', { name: '编辑研究计划' });
    if (locked) {
      expect(edit).toBeDisabled();
      expect(edit).toHaveAccessibleDescription(/修订待批/);
      const stage = screen.getByRole('region', { name: '研发阶段进展' });
      expect(stage).toHaveTextContent('计划变更待批');
      expect(stage).not.toHaveTextContent('推进中');
      expect(screen.queryByText('PLAN.md v0')).toBeNull();
    } else expect(edit).toBeEnabled();
  },
);

it('R1 B3 P2 文档切换保留路由返回状态，空计划有可访问告警', () => {
  const t = {
    ...task,
    head: {
      ...task.head,
      state: { ...task.head.state, plan_status: 'skipped', plan_md: '', plan_version: 0 },
    },
  };
  function Probe() {
    const location = useLocation();
    return <span data-testid="route-state">{JSON.stringify(location.state)}</span>;
  }
  render(
    <MemoryRouter initialEntries={[{ pathname: '/research/t', state: { returnTo: '/chat/c' } }]}>
      <Probe />
      <ResearchFixedDocuments task={t} onChanged={vi.fn()} onRefresh={vi.fn()} />
    </MemoryRouter>,
  );
  fireEvent.click(button('PLAN.md'));
  expect(screen.getByTestId('route-state')).toHaveTextContent('/chat/c');
  fireEvent.click(button('编辑研究计划'));
  const field = screen.getByRole('textbox', { name: 'Markdown 正文' });
  expect(screen.getByRole('alert')).toHaveTextContent('研究计划正文不能为空');
  expect(field).toHaveAccessibleDescription('研究计划正文不能为空。');
});

it.each([
  ['completed', 'low', 'h', '低风险', 'bg-[#eef5f2]'],
  ['completed', 'medium', 'h', '中风险', 'bg-[#fef3c7]'],
  ['completed', 'high', 'h', '高风险', 'bg-[#fef2f2]'],
  ['failed', 'unknown', 'h', '预审失败', 'bg-[#fef2f2]'],
  ['completed', 'low', 'old', '已过期：裁判源码已变更', 'bg-[#fef3c7]'],
  ['skipped_offline', 'unknown', 'h', '已跳过（当前为离线模式）', 'bg-canvas'],
  ['disabled', 'unknown', 'h', '已关闭', 'bg-canvas'],
  ['completed', 'unknown', 'h', '风险尚不明确', 'bg-canvas'],
] as const)(
  'R1 B4 科学性预审 %s %s %s 风险文字和颜色均表达含义',
  async (status, risk_level, sha, label, style) => {
    const { VerifierPrecheck } = await import('./VerifierPrecheck');
    render(
      <VerifierPrecheck
        task="t"
        series={
          {
            ...series,
            verifier_precheck: {
              status,
              risk_level,
              verifier_sha256: sha,
              summary: '独立核查',
              findings: [],
              checked_at: '2026-01-01T10:00:00Z',
              model_step_id: null,
            },
          } as Detail
        }
        disabled=""
        onChecked={vi.fn()}
      />,
    );
    expect(screen.getByText(label)).toHaveClass(style);
    const icon = screen.getByRole('region', { name: '锁裁判前科学性预审' }).querySelector('svg');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  },
);

it('R1 A1 P2 编码导航支持连续选择并在卸载时取消独立请求', async () => {
  const { AutopilotSummaryCard } = await import('./AutopilotLiveStrip');
  const { useScopedCommand } = await import('./autopilotApi');
  const { result } = renderHook(() => useScopedCommand('t:b:ss:1'));
  const requests: { signal: AbortSignal; resolve: (value: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((resolve) => requests.push({ signal: init.signal!, resolve })),
  );
  const open = vi.fn(),
    data = {
      ...baseView,
      active_session: {
        ...session('blocked_user', [
          { id: 'code', category: 'coding', title: '编码审批', ref_id: 'delegation' },
        ]),
        segment_index: 1,
      },
    } as unknown as import('./autopilotApi').Pilot;
  const ui = render(
    <MemoryRouter>
      <AutopilotSummaryCard
        cmd={result.current}
        task={task}
        branch="b"
        view={data}
        readOnly={false}
        refresh={vi.fn()}
        open={open}
      />
    </MemoryRouter>,
  );
  const visit = screen.getByRole('button', { name: /查看外部编码/ });
  fireEvent.click(button(/查看交接单/));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: '/research/t?tab=brief&branch=b&doc=handoff_md',
      label: '研发工作台 · 证据研究',
    }),
  );
  open.mockClear();
  fireEvent.click(visit);
  fireEvent.click(visit);
  expect(requests).toHaveLength(2);
  expect(requests[0].signal.aborted).toBe(true);
  ui.unmount();
  expect(requests[1].signal.aborted).toBe(true);
  await act(async () =>
    requests.forEach((x) =>
      x.resolve(Response.json({ delegation: { branch_id: 'b', series_id: 's' } })),
    ),
  );
  expect(open).not.toHaveBeenCalled();
});

const pendingView = {
  plan_status: 'approved',
  active_session: {
    ...session('blocked_user', [
      {
        id: 'item',
        category: 'other',
        title: '划分数据',
        node_id: 'node',
        suggested_options: ['按日期', '按来源'],
      },
      { id: 'withdrawn', category: 'async_withdrawn', title: '已撤回', node_id: 'node' },
    ]),
    segment_index: 1,
    async_ledger: [{ kind: 'knowledge_draft', title: '样本说明', ref_id: 'draft' }],
  },
};
const summaryName = '待你拍板汇总卡';
const barName = '持续推进续跑操作';
const savedMessage = '长程推进偏好已保存（将应用于新开启或下次续跑的任务）';

it('F05 仅剩 evaluation_dispute 时保留评审缺口与待拍板计数，不允许就地裁决', async () => {
  setup({
    view: {
      plan_status: 'approved',
      active_session: session('blocked_user', [
        { id: 'dispute', category: 'evaluation_dispute', title: '连续打回待核对' },
      ]),
      recent_evaluations: [evaluation],
    },
  });
  chat();
  const card = await screen.findByRole('region', { name: summaryName });
  const panel = within(card);
  expect(panel.getByText('最近评审缺口')).toBeVisible();
  expect(card).toHaveTextContent('仍缺一组观测');
  expect(card).toHaveTextContent('时延对照');
  expect(panel.getByRole('link', { name: /查看只读评审子任务/ })).toHaveAttribute(
    'href',
    '/runs/rr',
  );
  expect(panel.getByRole('link', { name: /查看打回历史/ })).toHaveAttribute(
    'href',
    '/research/t?tab=deliveries&branch=b',
  );
  expect(panel.getByRole('link', { name: /编辑 PLAN\.md/ })).toHaveAttribute(
    'href',
    '/research/t?tab=brief&branch=b&doc=plan_md',
  );
  const bar = screen.getByRole('region', { name: barName });
  expect(bar).toHaveTextContent('剩余 1 项待拍板');
  expect(bar).not.toHaveTextContent('全部已处理');
  expect(card).not.toHaveTextContent('没有待处理事项');
  expect(panel.queryAllByRole('button', { name: /标记已解决|忽略关闭/ })).toHaveLength(0);
});

it('R2 UX-1 完整卡自然展开，续跑条与输入框并存', async () => {
  setup({ view: pendingView });
  chat();
  const card = await screen.findByRole('region', { name: summaryName });
  expect(card.closest('.conversation')?.lastElementChild).toBe(card);
  expect(card).not.toHaveTextContent('收起汇总卡');
  expect(within(card).getByRole('button', { name: /查看交接单/ })).toBeVisible();
  fireEvent.click(button(/查看待审草稿与实验产出/));
  expect(card).toHaveTextContent('样本说明');
  expect(card.outerHTML).not.toMatch(/overflow-y-auto|max-h-\[\d+dvh\]/);
  const bar = screen.getByRole('region', { name: barName });
  expect(bar.closest('.composer-dock')).toContainElement(input());
  expect(bar).toHaveTextContent('剩余 2 项待拍板');
  expect(bar).not.toHaveTextContent('划分数据');
  expect(bar).toContainElement(button('继续推进'));
});

it('R2 UX-1 旧页只保留续跑条，停用时有说明并可切回逐轮', async () => {
  setup({ view: { ...pendingView, feature_enabled: false }, newer: 'next' });
  chat();
  await screen.findByRole('button', { name: '加载更新的消息' });
  const resume = await screen.findByRole('button', { name: '继续推进' });
  expect(resume).toBeDisabled();
  expect(resume).toHaveAccessibleDescription(/停用/);
  expect(button('切回逐轮协作')).toBeEnabled();
  expect(screen.queryByRole('region', { name: summaryName })).toBeNull();
  expect(screen.getByRole('region', { name: barName })).toContainElement(resume);
});

it('R2 UX-1 两段停顿间漏掉运行事件，仍同时重置选择和指引', async () => {
  const view = { ...pendingView };
  setup({ view });
  chat();
  fireEvent.click(await screen.findByRole('button', { name: '按日期' }));
  const guidance = screen.getByRole('textbox', { name: '补充续跑指引' });
  fireEvent.change(guidance, { target: { value: '第一段' } });
  stagePause(view, {
    ...session('blocked_user', pendingView.active_session.pending_decisions),
    segment_index: 2,
    revision: 8,
  });
  await waitFor(() => expect(button('按日期')).toHaveAttribute('aria-pressed', 'false'));
  expect(screen.getByRole('textbox', { name: '补充续跑指引' })).toHaveValue('');
  expect(guidance).not.toBeInTheDocument();
});

it('R2 UX-1 裁决请求在途时不得并发续跑或切换模式', async () => {
  let finish!: (r: Response) => void;
  const resolving = new Promise<Response>((r) => (finish = r));
  setup({ view: pendingView, resolving });
  chat();
  fireEvent.click(await screen.findByRole('button', { name: '标记已解决' }));
  try {
    expect(button('继续推进')).toBeDisabled();
    expect(button('切回逐轮协作')).toBeDisabled();
  } finally {
    await act(async () => finish(Response.json({ ...baseView, ...pendingView })));
  }
  await waitFor(() => expect(button('继续推进')).toBeEnabled());
});

it.each([false, true])(
  'R2 UX-2 编号整行互斥选择，提交最后选中的说明，自定义=%s',
  async (custom) => {
    const calls = setup({ view: pendingView });
    chat();
    const card = await screen.findByRole('region', { name: summaryName });
    const [first, second] = within(card).getAllByRole('article');
    const a = button('按日期'),
      b = button('按来源');
    expect(a).toHaveTextContent('1.');
    expect(b).toHaveTextContent('2.');
    expect(a).toHaveClass('w-full', 'items-start');
    const field = within(first).getByRole('textbox');
    expect(field).toHaveAttribute('placeholder', '其他：输入自定义裁决说明或备注（可选）…');
    expect(field.closest('label')).toHaveTextContent('3.');
    expect(b.nextElementSibling).toContainElement(field);
    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'true');
    fireEvent.focus(field);
    expect(a).toHaveAttribute('aria-pressed', 'false');
    fireEvent.change(field, { target: { value: '按设备' } });
    fireEvent.click(b);
    expect(b).toHaveAttribute('aria-pressed', 'true');
    expect(b).toHaveClass('border-brand');
    if (custom) fireEvent.focus(field);
    expect(within(second).getByRole('textbox')).toHaveAttribute('placeholder', '备注（可选）');
    expect(within(second).getByRole('button')).toHaveTextContent('已知晓并关闭');
    fireEvent.click(button('标记已解决'));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/item/resolve'))?.body).toMatchObject({
        resolution: 'resolved',
        note: custom ? '按设备' : '按来源',
        expected_revision: 7,
      }),
    );
  },
);

it.each(['running', 'blocked_user'])('R2 UX-3 已加载 %s 时仅显示阶段与真实态势', async (status) => {
  setup({ view: { plan_status: 'approved', active_session: session(status) } });
  chat();
  const lip = await screen.findByRole('region', { name: '当前研发任务' });
  await waitFor(() =>
    expect(lip).toHaveTextContent(status === 'running' ? '推进中' : '受阻待拍板'),
  );
  expect(lip).toHaveTextContent('探索澄清');
  expect(lip).not.toHaveTextContent('待推进');
});

function briefPage() {
  render(
    <MemoryRouter initialEntries={['/research/t?tab=brief']}>
      <Routes>
        <Route path="/research/:taskId" element={<ResearchPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

it('R2 UX-4 简报无手写阻塞时展示真实待拍板数', async () => {
  setup({ view: pendingView });
  briefPage();
  const brief = await screen.findByRole('region', { name: '实时研发态势看板' });
  await waitFor(() => expect(screen.getAllByText('受阻待拍板').length).toBeGreaterThan(0));
  expect(brief).not.toHaveTextContent('当前无阻塞');
  expect(brief).toHaveTextContent('推进受阻 · 有 2 项待你拍板（请返回对话末尾汇总卡处理）');
});

it('R2 UX-4 保留手写阻塞，消项后仍受阻时不误报无阻塞', async () => {
  const { ResearchBrief, sampleBrief } = await import('./ResearchBrief');
  const panel = (blockers: string, blocked: boolean) => (
    <MemoryRouter>
      <ResearchBrief brief={{ ...sampleBrief, blockers }} autopilotBlocked={blocked} />
    </MemoryRouter>
  );
  const ui = render(panel('缺授权', true));
  expect(ui.container).toHaveTextContent('缺授权');
  expect(ui.container).not.toHaveTextContent('推进受阻');
  ui.rerender(panel('', true));
  expect(ui.container).toHaveTextContent('推进受阻');
  expect(ui.container).not.toHaveTextContent('当前无阻塞');
  ui.rerender(panel('', false));
  expect(ui.container).toHaveTextContent('当前无阻塞');
});

it.each(['对话', '工作台'])('R2 UX-5 %s 跳过后补写计划，不能继续标成已跳过', async (where) => {
  setup({ view: { plan_status: 'skipped', plan_version: 1 } });
  if (where === '对话') chat();
  else briefPage();
  await waitFor(() => expect(document.body).toHaveTextContent('逐轮协作（已手写计划）'));
  expect(document.body).not.toHaveTextContent('逐轮协作（已跳过计划）');
});

it.each([
  ['passed', '通过', 'bg-[#eef5f2]'],
  ['rejected', '打回补证', 'bg-[#fef2f2]'],
  ['running', '核对中', 'bg-canvas'],
  ['interrupted', '已中断', 'bg-[#fef3c7]'],
])('R2 UX-6 评审 %s 结果与逐项核验使用独立语义色', async (status, label, color) => {
  const { EvaluationHistory } = await import('./EvaluationHistory');
  setup({
    history: [
      {
        ...evaluation,
        status,
        verdict_json: {
          ...evaluation.verdict_json,
          criteria_checks: [
            ...evaluation.verdict_json.criteria_checks,
            { criterion: '抽样', passed: true },
          ],
        },
      },
    ],
  });
  render(
    <MemoryRouter>
      <EvaluationHistory task="t" branch="b" empty />
    </MemoryRouter>,
  );
  const history = await screen.findByRole('region', { name: '本分支独立验收评审历史' });
  expect(
    within(history)
      .getAllByText(label)
      .some((el) => el.classList.contains(color)),
  ).toBe(true);
  expect(screen.getByText(/抽样/).closest('.border-l-2')).toHaveClass('border-brand');
  expect(screen.getByText(/时延控制/).closest('.border-l-2')).toHaveClass('border-danger');
  expect(screen.getByText(/时延对照/).closest('.border-l-2')).toHaveClass('border-danger');
});

it('R2 UX-7 保存成功后弹窗外提示应用时机，再打开清除', async () => {
  setup();
  render(<DefaultPrompts />);
  fireEvent.click(button('研发全局设置'));
  fireEvent.click(button('长程推进偏好'));
  fireEvent.click(await screen.findByRole('button', { name: '3 次' }));
  fireEvent.click(button('保存推进偏好'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent(savedMessage);
  fireEvent.click(button('研发全局设置'));
  expect(screen.queryByText(savedMessage)).toBeNull();
});

it('EXEC60 空作用域切到停顿段，在首帧点击不会被旧清理取消或解锁', () => {
  const signals: AbortSignal[] = [];
  function Probe({ scope }: { scope: string }) {
    const cmd = useScopedCommand(scope);
    const target = useRef<HTMLButtonElement>(null);
    // 提交后、被动 effect 清理前立即发起请求，稳定覆盖浏览器首次可点击的窗口。
    useLayoutEffect(() => {
      if (scope) target.current?.click();
    }, [scope]);
    return (
      <button
        ref={target}
        disabled={cmd.busy}
        onClick={() =>
          void cmd.execute(
            {},
            (_, signal) => {
              signals.push(signal);
              return new Promise<void>(() => {});
            },
            () => {},
          )
        }
      >
        裁决
      </button>
    );
  }
  const ui = render(<Probe scope="" />);
  ui.rerender(<Probe scope="pause:1" />);
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);
  expect(button('裁决')).toBeDisabled();
  ui.rerender(<Probe scope="" />);
  expect(signals[0].aborted).toBe(true);
  expect(button('裁决')).toBeEnabled();
});

it('EXEC60 批准回执同帧替换，保留四区块、手动收展和当次 Markdown', async () => {
  setup({ q: true });
  chat();
  const pending = await screen.findByRole('region', { name: '研究计划提案' });
  fireEvent.click(await screen.findByRole('button', { name: '批准并开启持续推进' }));
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: '研究计划批准操作' })).toBeNull(),
  );
  const card = screen.getByRole('region', { name: '研究计划提案' });
  expect(pending).not.toHaveClass('max-w-[74ch]');
  expect(card.closest('[data-turn-id="root"]')).toBeTruthy();
  expect(card).toHaveClass('border-line');
  for (const title of [
    '目标与不做边界',
    '可核验验收标准',
    '研究地图必答议题清单',
    '预计能力与需你拍板的环节',
  ])
    expect(card).toHaveTextContent(title);
  const status = within(card).getByRole('status');
  expect(status).toHaveTextContent('已批准研究计划 v2，已开启持续推进');
  expect(status).not.toHaveTextContent(/步|剩余|checkpoint|预算|倒计时/);
  expect(within(status).getByRole('button', { name: /查看工作台当前 PLAN.md/ })).toBeVisible();
  fireEvent.click(button('收起计划'));
  expect(card).toHaveTextContent('1 项必答议题');
  expect(card).not.toHaveTextContent('固定基线');
  expect(within(card).queryByText(/查看 PLAN.md 全文/)).toBeNull();
  fireEvent.click(button('展开计划'));
  fireEvent.click(button('查看 PLAN.md 全文'));
  expect(card.querySelector('.markdown')).toHaveTextContent('核对计划');
});

it.each([
  ['approve_step', false, undefined, '已批准研究计划，已进入逐轮协作'],
  ['approve_autopilot', false, 0, '已批准研究计划，已开启持续推进'],
  ['skip_plan', true, undefined, '已保留原计划，本次变更提案未应用'],
  ['skip_plan', false, undefined, '已跳过本次研究计划，直接进入研究'],
  ['revise', false, undefined, '已退回修订，等待更新研究计划'],
] as const)(
  'EXEC60 先到事件不双卡，历史只读 %s revision=%s',
  (choice, is_revision, plan_version, label) => {
    const item: ThreadItem = {
      id: 'plan:q',
      kind: 'plan_proposal',
      question_id: 'q',
      request: { ...proposal, is_revision },
      answer: { choice, plan_version },
      resolved_at: '2026-12-29T15:04:00Z',
    };
    const timeline = (activePlanQuestionId: string | null) => (
      <MemoryRouter>
        <TurnView
          turn={testTurn({ id: 'root', items: [item] })}
          activePlanQuestionId={activePlanQuestionId}
          anchor={null}
          onFork={async () => {}}
          forkBusy={false}
        />
      </MemoryRouter>
    );
    const ui = render(timeline('q'));
    expect(screen.queryByRole('region')).toBeNull();
    ui.rerender(timeline(null));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(label);
    expect(status).not.toHaveTextContent(/v0|步数|剩余/);
    expect(status.querySelector('time')).toHaveClass('whitespace-nowrap', 'tabular-nums');
    expect(within(status).queryByRole('button')).toBeNull();
  },
);

it.each([
  [1, 0, 0, '1 系列'],
  [1, 4, 1, '1 待处理'],
  [1, 4, 0, '4'],
  [0, 0, 0, '0'],
] as const)('EXEC60 实验系列 %i 运行 %i 待处理 %i', async (series, total, pending, label) => {
  setup({
    taskData: {
      ...task,
      workbench: {
        git: { branch_name: 'main' },
        counts: {
          experiment_series_total: series,
          experiments_total: total,
          experiments_pending: pending,
        },
      },
    } as ResearchTask,
  });
  briefPage();
  const tabs = await screen.findByRole('tablist', { name: '研发工作台视图' });
  const list = within(tabs).getAllByRole('tab');
  expect(list).toHaveLength(5);
  expect(list[2].querySelector('span')?.textContent).toBe(label);
  expect(list[2].querySelector('span')).toHaveClass('tabular-nums');
  expect(tabs).toHaveClass('max-md:flex-wrap', 'max-md:overflow-x-visible');
  for (const tab of list)
    expect(tab).toHaveClass('max-md:rounded-lg', 'max-md:aria-selected:bg-[#eef5f2]');
});

it('EXEC60 回到底部浮钮窄屏靠右且有底部留白', async () => {
  setup({ newer: 'after:root' });
  chat();
  expect(await screen.findByRole('button', { name: '回到最新消息' })).toHaveClass(
    'max-md:left-auto',
    'max-md:right-3',
    'max-md:top-[-44px]',
    'left-[calc(50%_-_18px)]',
  );
  expect(document.querySelector('.chat-content')).toHaveClass('max-md:pb-14');
});

it('EXEC-63 R1 切分支读取期间不对错配旧分支发 autopilot 请求',async()=>{
  const calls = setup({ taskData:{...task,viewed_branch_id:'old',head:{...task.head,branch_id:'old'}} });
  const original=window.fetch;
  vi.stubGlobal('fetch',(url:string,init?:RequestInit)=> original(url==='/api/research-tasks/t?branch_id=b'?'/api/research-tasks/t':url,init));
  render(<MemoryRouter initialEntries={['/research/t?branch=b&tab=brief']}><Routes>
    <Route path="/research/:taskId" element={<ResearchPage/>}/>
  </Routes></MemoryRouter>);
  await screen.findByRole('region',{name:'研发阶段进展'});
  await act(async()=>{});
  expect(calls.some(call=>call.url.includes('/autopilot?')&&call.url.includes('branch_id=old'))).toBe(false);
});


it('EXEC-63 R1 等待路由提交时不得因工作区刷新重发旧分支 autopilot',async()=>{
  const stale={...task,viewed_branch_id:'old',viewed_branch_name:'old',viewed_branch_archived:true,head:{...task.head,branch_id:'old'}};
  const calls=setup({taskData:stale});
  const original=window.fetch;
  vi.stubGlobal('fetch',(url:string,init?:RequestInit)=>url==='/api/research-tasks/t?branch_id=b'
    ? Promise.resolve(Response.json({...task,viewed_branch_id:'b',viewed_branch_name:'main'}))
    :original(url==='/api/research-tasks/t?branch_id=old'?'/api/research-tasks/t':url,init));
  let finish!:()=>void;
  const deferred=new Promise<void>(resolve=>{finish=resolve;});
  const router=createMemoryRouter([{
    path:'/research/:taskId',
    loader:({request})=>new URL(request.url).searchParams.get('branch')==='b'?deferred:null,
    element:<ResearchPage/>,
  }],{initialEntries:['/research/t?branch=old']});
  const tree=(version:number)=><WorkspaceContext.Provider value={{version,refresh:()=>{}}}><RouterProvider router={router}/></WorkspaceContext.Provider>;
  const view=render(tree(0));
  try {
    const main=await screen.findByRole('button',{name:'切回主分支'});
    await waitFor(()=>expect(calls.some(call=>call.url.includes('/autopilot?')&&call.url.includes('branch_id=old'))).toBe(true));
    fireEvent.click(main);
    await waitFor(()=>expect(router.state.navigation.state).toBe('loading'));
    expect(router.state.location.search).toBe('?branch=old');
    const start=calls.length;
    view.rerender(tree(1));
    await act(async()=>{});
    expect(calls.slice(start).some(call=>call.url.includes('/autopilot?')&&call.url.includes('branch_id=old'))).toBe(false);
  } finally {
    await act(async()=>finish());
  }
  await waitFor(()=>expect(router.state.location.search).toBe('?branch=b'));
  await waitFor(()=>expect(calls.some(call=>call.url.includes('/autopilot?')&&call.url.includes('branch_id=b'))).toBe(true));
});
