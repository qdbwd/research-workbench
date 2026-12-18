import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ComposerSession } from '../chat/drafts/session';
import { useResearchChat } from './chatPlugin';
import { ResearchControls } from './ResearchControls';
import { ResearchFocus } from './ResearchFocus';
import { ResearchConversationControl, ResearchConversationDialog } from './ResearchConversation';
import { ResearchDockLip } from './ResearchDockLip';
import { ResearchPage } from './ResearchPage';
import { EmbeddedResearchMap, ResearchMapPage } from './ResearchMapPage';
import { EmbeddedResearchDeliveries } from './ResearchDeliveries';
import { ResearchCommitMap } from './ResearchCommitMap';
import { buildDiffGroups, SplitDiff } from './ResearchSnapshot';
import { AdoptionDetails } from './ResearchAdoption';
import type { ResearchTask } from './api';
import type { AdoptionPreview, MapComparison, ResearchMap } from './mapApi';

const task: ResearchTask = {
  id: 'task', title: '核对网关压测', status: 'open', home_conversation_id: 'chat',
  control_version: 1, main_branch_id: 'branch', write_branch_id: 'branch', created_at: '2026-12-02',
  head: {
    id: 'rev', number: 2, reason: '更新证据', created_at: '2026-12-02', parent_revision_id: 'v1', branch_id: 'branch',
    state: {
      phase: 'investigation',
      brief: { goal: '核对', scope: '已定范围', constraints: '', acceptance_criteria: '', key_decisions: '', blockers: '', next_action: '' },
    },
  },
  workbench: {
    counts: { map_nodes: 1, map_required_total: 1, map_required_resolved: 0, deliveries_total: 1, deliveries_pending: 1,
      experiments_total: 1, experiments_pending: 0, commits_total: 0, branches_total: 1 },
    git: { branch_name: 'main', latest_commit_number: null, latest_commit_message: null, latest_commit_id: null,
      uncommitted_node_changes: 1, uncommitted_brief_changed: true, uncommitted_total: 2 },
    available_skills: [{ name: 'deep-research', description: '受管深度调研' }],
    stage_prompts: { version: 2, common: '共用段', exploration: '探索段', investigation: '调研段',
      validation: '完整核查指令', synthesis: '综合段' },
    latest_delivery: null,
  },
};
const node: ResearchMap['nodes'][number] = {
  id: 'node', parent_id: null, required: true, question: '网关的限流阈值是多少？', status: 'investigating',
  criteria: '核对固定样本', reason: '', conclusion: '当前为 100ms', details: '**固定原文**',
  evidence_ids: [], related: [], evidence: [], diff_vs_baseline: 'added',
  linked_experiments: [{ id: 'exp', question: '压测复核', status: 'completed', evidence_id: 'evidence', created_at: '2026-12-02' }],
  linked_deliveries: [{ id: 'd1', title: '固定成果', status: 'submitted', source_revision_id: 'rev' }],
};
const map: ResearchMap = { revision_id: 'rev', number: 2, nodes: [node], baseline_kind: 'first_revision' };

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('uses the chosen branch for a clean conversation and lists only the branch active and historical conversations', async () => {
  const changed = vi.fn();
  const switched = { ...task, home_conversation_id: 'fresh', write_branch_id: 'alternative', control_version: 2 };
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/conversation/bind')
    ? { task: switched, conversation: { id: 'fresh', title: '干净会话' } }
    : { items: [{ id: 'branch', active_conversation: { id: 'chat', title: '现用会话' },
      history_conversations: [{ id: 'old', title: '上一会话' }] }] }));
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  const first = render(<MemoryRouter><ResearchConversationControl task={task} onChanged={changed} onRefresh={vi.fn()} /></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: '分支会话' }));
  expect(await screen.findByRole('menuitem', { name: /现用会话.*当前活跃/ })).toHaveAttribute('href', '/chat/chat');
  expect(screen.getByRole('menuitem', { name: /上一会话.*历史/ })).toHaveAttribute('href', '/chat/old');
  expect(screen.getByRole('menuitem', { name: '放弃并新开干净会话' })).toBeVisible();
  expect(screen.queryByRole('menuitem', { name: /解除|关联空闲会话/ })).not.toBeInTheDocument();
  first.unmount();
  render(<MemoryRouter><ResearchConversationDialog task={task} branchId="alternative"
    onClose={vi.fn()} onChanged={changed} /></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: '新开会话' }));
  await waitFor(() => expect(changed).toHaveBeenCalledWith(switched));
  const options = (fetch.mock.calls as unknown as [string, RequestInit][]).find(([url]) => url.endsWith('/conversation/bind'))![1];
  expect(JSON.parse(String(options.body))).toMatchObject({ mode: 'new', branch_id: 'alternative', expected_control_version: 1 });
});

it('switches the dock branch through a conversation choice and preserves full-row menu actions', async () => {
  const changed = vi.fn();
  const switched = { ...task, write_branch_id: 'alternative', write_branch_name: '替代路线', write_version: 2 };
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/branches') ? { items: [
    { id: 'branch', name: 'main', archived_at: null },
    { id: 'alternative', name: '替代路线', archived_at: null, active_conversation: { id: 'fresh', title: '当前会话' },
      history_conversations: [{ id: 'prior', title: '历史会话' }] },
    { id: 'archived', name: '旧线路', archived_at: 'date' },
  ] } : { task: switched, conversation: { id: 'prior', title: '历史会话' } }));
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  render(<MemoryRouter><ResearchDockLip task={task} onOpenWorkbench={vi.fn()} onChanged={changed} /></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: /切换写入分支/ }));
  const selected = await screen.findByRole('menuitemradio', { checked: true });
  expect(selected).toHaveClass('bg-[#eef5f2]', 'text-brand', 'hover:bg-[#eef5f2]');
  expect(selected).not.toHaveClass('text-ink');
  await user.click(screen.getByRole('menuitemradio', { name: '替代路线' }));
  const choice = within(screen.getByRole('dialog', { name: '切换工作分支' }));
  expect(choice.getByRole('radio', { name: '使用该分支已有会话' })).toBeChecked();
  await user.click(choice.getByRole('combobox', { name: '选择目标分支会话' }));
  await user.click(screen.getByRole('option', { name: /历史会话.*选中即激活/ }));
  await user.click(choice.getByRole('button', { name: '确认切换' }));
  await waitFor(() => expect(changed).toHaveBeenCalledWith(switched));
  await user.click(screen.getByRole('button', { name: '更多研发操作' }));
  const menu = within(screen.getByRole('menu', { name: '更多研发操作' }));
  expect(menu.getByRole('menuitem', { name: '研发成果' })).not.toHaveClass('border');
  expect(menu.queryByRole('menuitem', { name: '解除会话关联' })).not.toBeInTheDocument();
  const [, options] = (fetch.mock.calls as unknown as [string, RequestInit][]).find(([url]) => url.endsWith('/write-branch'))!;
  expect(JSON.parse(String(options.body))).toMatchObject({ branch_id: 'alternative', conversation_mode: 'use_existing', conversation_id: 'prior' });
  const cancel = menu.getByRole('menuitem', { name: '取消任务' });
  expect(cancel).toHaveClass('text-danger', 'hover:bg-[#fef2f2]');
  expect(cancel).not.toHaveClass('text-ink', 'hover:bg-[#f3f4f6]');
});

it('allows an ended task to restart only from a fresh unarchived fork in the dock', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [
    { id: 'branch', name: 'main', head: task.head },
    { id: 'used', name: '已使用分叉', fork_commit_id: 'base', head: { ...task.head, number: 2 } },
    { id: 'fresh', name: '新分叉', fork_commit_id: 'base', head: { ...task.head, number: 1 } },
  ] })));
  const user = userEvent.setup();
  render(<MemoryRouter><ResearchDockLip task={{ ...task, status: 'completed' }} onOpenWorkbench={vi.fn()} onChanged={vi.fn()} /></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: /切换写入分支/ }));
  expect(await screen.findByRole('menuitemradio', { name: '已使用分叉' })).toBeDisabled();
  expect(screen.getByRole('menuitemradio', { name: '新分叉' })).toBeEnabled();
});

it('locks a chosen stage and previews the frozen phase text without offering managed skill buttons', async () => {
  const fetch = vi.fn(async () => Response.json(task));
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  render(<MemoryRouter><ResearchFocus task={task} onClose={vi.fn()} onRefresh={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('button', { name: /由助手自动推进/ })).toHaveAttribute('aria-pressed', 'true');
  await user.click(dialog.getByRole('button', { name: /手动指定并锁定阶段/ }));
  await user.click(dialog.getByRole('button', { name: /③ 验证核查/ }));
  expect(dialog.queryByRole('button', { name: /@deep-research/ })).not.toBeInTheDocument();
  await user.type(dialog.getByRole('textbox', { name: /补充指令/ }), '先核对压测');
  await user.click(dialog.getByRole('button', { name: /展开完整提示词/ }));
  expect(dialog.getByText('完整核查指令')).toBeVisible();
  expect(dialog.getByRole('button', { name: /收起完整提示词/ }).querySelector('svg')).toHaveClass('rotate-180');
  expect(dialog.queryByText('共用段')).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
  await user.click(dialog.getByRole('button', { name: '保存设置' }));
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
    phase: 'validation', pinned: true, custom_instructions: '先核对压测',
  });
});

it('opens the shared topic and brief directly in the companion', async () => {
  vi.stubGlobal('fetch', async () => Response.json(map));
  const pinned = { ...task, current_topic: { ...node, revision_id: task.head.id, branch_id: task.main_branch_id } };
  const topic = vi.fn(), brief = vi.fn(), user = userEvent.setup();
  render(<MemoryRouter><ResearchDockLip task={pinned} onOpenWorkbench={brief} onOpenTopic={topic} onChanged={vi.fn()} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: new RegExp(node.question) })).toBeVisible();
  expect(screen.queryByText(/专业方法/)).not.toBeInTheDocument();
  expect(topic).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: /在右侧查看研发任务/ }));
  expect(brief).toHaveBeenCalledWith('brief');
  await user.click(screen.getByRole('button', { name: new RegExp(node.question) }));
  expect(topic).toHaveBeenCalledWith(node.id);
});

it('opens a deep-linked node in reading mode, switches to the graph, and saves without a change reason', async () => {
  const posts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      posts.push(JSON.parse(String(options.body)));
      if (posts.length === 1) return Response.json({ detail: '地图已更新', code: 'map_conflict' }, { status: 409 });
      return Response.json({ task, map });
    }
    if (url.endsWith('/map')) return Response.json(map);
    if (url.includes('/revisions') || url.includes('/map/evidence')) return Response.json({ items: [] });
    if (url.endsWith('/working-diff')) return Response.json({ difference: null });
    return Response.json(task);
  }));
  const user = userEvent.setup();
  render(<MemoryRouter><EmbeddedResearchMap taskId="task" initialNodeId="node" /></MemoryRouter>);
  expect(await screen.findByRole('heading', { name: node.question })).toBeVisible();
  expect(screen.queryByRole('form', { name: '编辑研究主题' })).not.toBeInTheDocument();
  const status = screen.getByRole('combobox', { name: '快捷修改主题状态' });
  await user.click(status);
  expect(screen.getAllByRole('option')).toHaveLength(6);
  await user.click(screen.getByRole('option', { name: '待复核' }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({
    operation_id: expect.any(String), operation: { action: 'save', node: { id: node.id, status: 'needs_review' } },
  });
  expect(posts[0]).not.toHaveProperty('reason');
  await screen.findByText('地图已更新');
  await waitFor(() => expect(status).toBeEnabled());
  await user.click(status);
  await user.click(screen.getByRole('option', { name: '待复核' }));
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1].operation_id).not.toBe(posts[0].operation_id);
  expect(screen.getByRole('link', { name: /压测复核/ })).toHaveAttribute('href', '/research/task?tab=experiments&attempt=exp');
  expect(screen.getByRole('link', { name: /固定成果/ })).toHaveAttribute('href', '/research/task?tab=deliveries&delivery=d1');
  expect(screen.queryByRole('button', { name: /展开 Markdown 原文/ })).toBeNull();
  expect(screen.getByText('固定原文').tagName).toBe('STRONG');
  await user.click(screen.getByRole('button', { name: '导图视图' }));
  expect(within(screen.getByRole('region', { name: '研究拓扑导图' })).getByRole('button', { name: /限流阈值/ })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByRole('button', { name: '编辑主题' }));
  const form = within(screen.getByRole('form', { name: '编辑研究主题' }));
  await user.type(form.getByRole('textbox', { name: /^结论$/ }), '，待复核');
  await user.click(form.getByRole('button', { name: '保存修改' }));
  expect(posts[2]).toMatchObject({ reason: '', operation: { action: 'save' } });
  await waitFor(() => expect(screen.queryByRole('form', { name: '编辑研究主题' })).not.toBeInTheDocument());
});

it('renders Markdown, accepts without a reason, and supports draft, download and fork plus restart', async () => {
  let status = 'submitted';
  let restarts = 0;
  let reviews = 0;
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const initial = { ...task, status: 'awaiting_acceptance' };
  const accepted = { ...task, status: 'completed', control_version: 2 };
  const live = { ...task, status: 'open', write_branch_id: 'fork', control_version: 3 };
  const blobUrl = vi.fn(() => 'blob:research-md');
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: blobUrl, revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(options.body)) });
      if (url.endsWith('/review')) {
        if (reviews++ === 0) return Response.json({ detail: '成果状态已更新' }, { status: 409 });
        status = 'accepted';
        return Response.json({ task: accepted });
      }
      if (url.endsWith('/knowledge-draft')) return Response.json({ draft: { id: 'knowledge-draft' } });
      if (url.endsWith('/branches')) return Response.json({ id: 'fork' });
      if (url.endsWith('/restart')) {
        if (restarts++ === 0) return Response.json({ message: '临时中断' }, { status: 503 });
        return Response.json(live);
      }
    }
    if (!url.endsWith('/deliveries')) return Response.json(status === 'accepted' ? accepted : initial);
    return Response.json({ items: [{
      id: 'd1', status, drain_state: 'settled', branch_id: 'branch', branch_name: 'main',
      source_revision_id: 'rev', created_at: '2026-12-02', acceptance_commit_id: status === 'accepted' ? 'commit' : null,
      content: { title: '固定成果', diagnosis: '**阈值核对**完毕', recommendations: '- 保留固定样例', materials: [] },
      evidence: [], blockers: [],
    }] });
  });
  const onChanged = vi.fn();
  const user = userEvent.setup();
  const view = (current: ResearchTask) => <MemoryRouter><EmbeddedResearchDeliveries task={current} onChanged={onChanged} /></MemoryRouter>;
  const { rerender } = render(view(initial));
  expect((await screen.findByText('阈值核对')).tagName).toBe('STRONG');
  expect(screen.getByPlaceholderText('验收备注（可选，同步作为里程碑提交说明；留空可直接通过验收）')).toHaveAttribute('maxlength', '1000');
  await user.click(screen.getByRole('button', { name: /通过验收/ }));
  await screen.findByText('成果状态已更新');
  await user.click(screen.getByRole('button', { name: /通过验收/ }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(accepted));
  expect(posts[0].body).not.toHaveProperty('reason');
  expect(posts[1].body).not.toHaveProperty('reason');
  expect(posts[1].body.operation_id).not.toBe(posts[0].body.operation_id);
  rerender(view(accepted));
  await user.click(await screen.findByRole('button', { name: /一键转为知识库草稿/ }));
  expect(await screen.findAllByRole('link', { name: /前往审阅草稿/ })).toHaveLength(2);
  await user.click(screen.getAllByRole('button', { name: /下载 .md/ }).at(-1)!);
  expect(blobUrl).toHaveBeenCalledWith(expect.any(Blob));
  await user.click(screen.getByRole('button', { name: /基于本次验收开启新一轮研发/ }));
  const dialog = within(screen.getByRole('dialog'));
  await user.type(dialog.getByRole('textbox', { name: '新分支名称' }), '复核阈值');
  await user.click(dialog.getByRole('button', { name: '创建分支并开启新一轮' }));
  expect(await dialog.findByText('分支已创建，点击重试继续开启新一轮')).toBeVisible();
  expect(dialog.getByRole('textbox', { name: '新分支名称' })).toBeDisabled();
  await user.click(dialog.getByRole('button', { name: '重试开启新一轮' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(live));
  const forks = posts.filter(({ url }) => url.endsWith('/branches'));
  expect(forks).toHaveLength(1);
  expect(forks[0].body).toMatchObject({ source_commit_id: 'commit', name: '复核阈值' });
  expect(posts.at(-1)?.body).toEqual(posts.at(-2)?.body);
});



it('selects a new URL anchor on the standalone map and clears an open editor on revision changes', async () => {
  const second = { ...node, id: 'second', question: '下一项地图议题' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/map/evidence')) return Response.json({ items: [] });
    if (url.includes('/map')) return Response.json({ ...map, nodes: [node, second] });
    if (url.includes('/revisions')) return Response.json({ items: [{ id: 'rev', number: 2, reason: '旧版' }] });
    return Response.json(task);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/research/task/map?node=node']}>
    <Link to="/research/task/map?node=second">第二项深链</Link>
    <Link to="/research/task/map?node=second&revision=rev">固定历史</Link>
    <Routes><Route path="/research/:taskId/map" element={<ResearchMapPage />} /></Routes>
  </MemoryRouter>);
  const edit = await screen.findByRole('button', { name: '编辑主题' });
  await user.click(edit);
  expect(screen.getByRole('form', { name: '编辑研究主题' })).toBeVisible();
  await user.click(screen.getByRole('link', { name: '第二项深链' }));
  expect(await screen.findByRole('heading', { name: second.question })).toBeVisible();
  expect(screen.queryByRole('form', { name: '编辑研究主题' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '添加子主题' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  await user.click(screen.getByRole('link', { name: '固定历史' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it.each([200, 404])('resolves brief progress after the run returns HTTP %i', async (status) => {
  let done = false;
  let resolveRun!: (result: Response) => void;
  const pendingRun = new Promise<Response>((resolve) => { resolveRun = resolve; });
  const messages: { content: string }[] = [];
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url.endsWith('/messages') && options?.method === 'POST') {
      messages.push(JSON.parse(String(options.body)));
      return Response.json({ id: 'brief-run' });
    }
    if (url === '/api/runs/brief-run') return pendingRun;
    if (done) return Response.json({
      ...task,
      head: {...task.head, id: 'filled', number: 3, state: {
        ...task.head.state, brief: {...task.head.state.brief, constraints: '仅比较固定资料'},
      }},
    });
    return Response.json(task);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/research/task']}><Routes>
    <Route path="/research/:taskId" element={<ResearchPage />} />
  </Routes></MemoryRouter>);
  const fill = await screen.findByRole('button', { name: '让助手补全空白项' });
  expect(screen.queryByText('已定范围')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /范围、约束与验收口径/ }));
  expect(screen.getByText('已定范围')).toBeVisible();
  await user.click(fill);
  expect(await screen.findByRole('progressbar', { name: '助手正在补全空白项' })).toBeVisible();
  expect(messages[0].content).toContain('保留已填写内容');
  done = status === 200;
  resolveRun(status === 200
    ? Response.json({ status: 'completed' })
    : Response.json({ detail: '补全运行已失效' }, { status }));
  expect(await screen.findByText(status === 200 ? '仅比较固定资料' : '补全运行已失效')).toBeVisible();
  expect(screen.getByText('已定范围')).toBeVisible();
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
});

it('uses five underline tabs in the full workbench and retains the pending delivery badge', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(task)));
  render(<MemoryRouter initialEntries={['/research/task']}><Routes>
    <Route path="/research/:taskId" element={<ResearchPage />} />
  </Routes></MemoryRouter>);
  const tabs = within(await screen.findByRole('tablist', { name: '研发工作台视图' }));
  expect(tabs.getAllByRole('tab')).toHaveLength(5);
  const active = tabs.getByRole('tab', { name: '简报与方法', selected: true });
  expect(active).toHaveClass('border-b-2', 'aria-selected:border-brand');
  const pending = tabs.getByRole('tab', { name: /研发成果/, selected: false });
  expect(pending).toHaveClass('border-transparent');
  expect(pending).not.toHaveClass('border', 'border-line');
  expect(within(pending).getByText('1 待验收')).toHaveClass('bg-[#b45309]');
});

it('activates a history row without following its link', async () => {
  const user = userEvent.setup();
  const changed = vi.fn();
  const refresh = vi.fn();
  const updated = { ...task, home_conversation_id: 'old', control_version: 2 };
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/activate')
    ? { task: updated, conversation: { id: 'old' } }
    : { items: [{ id: 'branch', history_conversations: [{ id: 'old', title: '旧记录' }] }] }));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><ResearchConversationControl task={task} onChanged={changed} onRefresh={refresh} /></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: '分支会话' }));
  await user.click(await screen.findByRole('menuitem', { name: '设为活跃' }));
  await waitFor(() => expect(changed).toHaveBeenCalledWith(updated));
  expect(refresh).toHaveBeenCalled();
  expect(screen.getByRole('menu')).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/conversation\/activate$/),
    expect.objectContaining({ body: expect.stringContaining('"conversation_id":"old"') }));
});

it('mounts the historical conversation action in the composer slot and unlocks on activation', async () => {
  const session = new ComposerSession('old');
  const user = userEvent.setup();
  const historical = { ...task, conversation_role: 'history', conversation_branch_id: 'branch' };
  const activated = { ...task, conversation_role: 'active', home_conversation_id: 'old', control_version: 2 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/activate')
    ? { task: activated, conversation: { id: 'old' } } : historical)));
  function Probe() {
    const chat = useResearchChat({ conversationId: 'old', composerSession: session, composerState: session.snapshot(),
      archived: false, checkingArchive: false, domainRevision: '1' });
    return <div data-testid="tray" data-readonly={chat.submission.readOnly}>{chat.topBannerSlot}</div>;
  }
  render(<MemoryRouter><Probe /></MemoryRouter>);
  const tray = screen.getByTestId('tray');
  const activate = await within(tray).findByRole('button', { name: '重新设为本分支活跃会话' });
  expect(tray).toHaveAttribute('data-readonly', 'true');
  await user.click(activate);
  await waitFor(() => expect(tray).toHaveAttribute('data-readonly', 'false'));
});

it.each([
  ['detail', 'closed'], ['dock', 'closed'],
  ['detail', 'completed'], ['dock', 'completed'],
] as const)('requires explicit confirmation to reopen from %s when %s', async (entry, status) => {
  const user = userEvent.setup();
  const changed = vi.fn();
  const terminal = { ...task, status };
  const fetch = vi.fn(async () => Response.json(task));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter>{entry === 'dock'
    ? <ResearchDockLip task={terminal} onOpenWorkbench={vi.fn()} onChanged={changed} />
    : <ResearchControls task={terminal} onChanged={changed} />}</MemoryRouter>);
  if (entry === 'dock') await user.click(screen.getByRole('button', { name: '更多研发操作' }));
  await user.click(screen.getByText('重新打开任务'));
  expect(screen.getByRole('dialog')).toHaveTextContent('已中止的自动迭代不会自动恢复，需要时请重新开启');
  expect(fetch).not.toHaveBeenCalledWith(expect.stringMatching(/control$/), expect.anything());
  expect(changed).not.toHaveBeenCalled();
  await user.click(screen.getByText('确认重新打开'));
  await waitFor(() => expect(changed).toHaveBeenCalledWith(task));
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/control$/),
    expect.objectContaining({ body: expect.stringContaining('"action":"reopen"') }));
});

it('refreshes the task snapshot on 409 in the read-only banner and clears branch menu activation errors on reopen', async () => {
  const user = userEvent.setup();
  const session = new ComposerSession('old');
  const historical = { ...task, conversation_role: 'history', conversation_branch_id: 'branch' };
  let taskFetches = 0;
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/activate')) return Response.json({ code: 'control_conflict', detail: '任务状态已变更' }, { status: 409 });
    if (url.endsWith('/research-task')) {
      taskFetches += 1;
      return Response.json(historical);
    }
    return Response.json({ items: [{ id: 'branch', history_conversations: [{ id: 'old', title: '旧记录' }] }] });
  });
  vi.stubGlobal('fetch', fetch);

  function Probe() {
    const chat = useResearchChat({ conversationId: 'old', composerSession: session, composerState: session.snapshot(),
      archived: false, checkingArchive: false, domainRevision: '1' });
    return <div>{chat.topBannerSlot}</div>;
  }

  const first = render(<MemoryRouter><Probe /></MemoryRouter>);
  const bannerBtn = await screen.findByRole('button', { name: '重新设为本分支活跃会话' });
  const before = taskFetches;
  await user.click(bannerBtn);
  expect(await screen.findByText('任务状态已变更')).toBeVisible();
  await waitFor(() => expect(taskFetches).toBeGreaterThan(before));
  first.unmount();

  const onRefresh = vi.fn();
  render(<MemoryRouter><ResearchConversationControl task={task} onChanged={vi.fn()} onRefresh={onRefresh} /></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: '分支会话' }));
  const activateBtn = await screen.findByRole('menuitem', { name: '设为活跃' });
  expect(activateBtn).toHaveClass('cursor-pointer', 'hover:bg-[#eef5f2]', 'focus-visible:bg-[#eef5f2]');
  await user.click(activateBtn);
  expect(await screen.findByText('任务状态已变更')).toBeVisible();
  expect(onRefresh).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: '分支会话' }));
  await user.click(screen.getByRole('button', { name: '分支会话' }));
  await screen.findByRole('menuitem', { name: '设为活跃' });
  expect(screen.queryByText('任务状态已变更')).not.toBeInTheDocument();
});

it('renders inline map links and shows only active deduplicated excerpts while folding the tree', async () => {
  const activeExcerpt = {id:'ex-1',url:'/research/task/evidence/ex-1',available:true,title:'实验回执',quote:'固定'};
  const retired = {id:'old-ev',url:null,available:false,title:undefined,quote:''};
  const current = {...node, conclusion:'[正文依据](/sources/s) [已引用回执](/research/task/evidence/ex-1)', evidence:[activeExcerpt, retired]};
  const second = {...node,id:'second',question:'另一个议题', evidence:[activeExcerpt, retired]};
  vi.stubGlobal('fetch', async (url:string) => Response.json(url.includes('/map') ? {...map,nodes:[current,second]} : task));
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/research/task/map']}><Routes>
    <Route path="/research/:taskId/map" element={<ResearchMapPage />} />
  </Routes></MemoryRouter>);
  const link = await screen.findByRole('link',{name:'正文依据'});
  expect(screen.queryByText('附带摘录与回执')).toBeNull();
  expect(screen.getByText('1 条摘录与回执')).toBeVisible();
  expect(screen.getByText('补充说明')).toBeVisible();
  await user.click(link);
  expect(screen.queryByText('研究主题')).toBeNull();
  await user.click(screen.getByText(/切换主题/));
  await user.click(screen.getByText('另一个议题'));
  expect(screen.getByText('附带摘录与回执')).toBeVisible();
  expect(screen.getByRole('link', { name: '实验回执' })).toBeVisible();
  await user.click(screen.getByLabelText('收起右侧分栏'));
  expect(screen.getByText('研究主题')).toBeVisible();
});

it('keeps the delivery branch in fixed revision and snapshot links when writing elsewhere', async () => {
  const delivery = {
    id: 'd', status: 'accepted', branch_id: 'main/a&b', branch_name: 'main', source_revision_id: 'rev/old',
    content: { title: '诊断', diagnosis: '诊断结果', recommendations: '复核', materials: [] },
    evidence: [], blockers: [],
  };
  vi.stubGlobal('fetch', async (url: string) => Response.json(
    url.includes('/deliveries') ? { items: [delivery] } : { ...map, nodes: [{ ...node, id: 'node/1' }] },
  ));
  const user = userEvent.setup();
  render(<MemoryRouter><EmbeddedResearchDeliveries task={{ ...task, main_branch_id: delivery.branch_id }}
    branchId={delivery.branch_id} onChanged={vi.fn()} /></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: /查看支撑本成果的研究地图快照/ }));
  const card = await screen.findByRole('link', { name: /网关的限流阈值/ });
  const fixed = '/research/task?tab=map&branch=main%2Fa%26b&revision=rev%2Fold';
  expect(screen.getByRole('link', { name: /查看固定研究版本/ })).toHaveAttribute('href', fixed);
  expect(screen.getByRole('link', { name: /在研究地图中打开只读视图/ })).toHaveAttribute('href', fixed);
  expect(card).toHaveAttribute('href', fixed + '&node=node%2F1');
});

it('opens delivery Markdown and anchored materials as tabs', async () => {
  vi.stubGlobal('fetch', async (url:string) => Response.json(url.includes('/deliveries') ? {items:[{
    id:'d',status:'submitted',branch_id:'branch',branch_name:'main',source_revision_id:'rev',
    content:{title:'诊断',diagnosis:'[行内文档](/knowledge/k)',recommendations:'复核',
      materials:[{source_id:'s',source_version_id:'v',title:'锚定样本'}]},evidence:[],blockers:[],
  }]} : {title:'正文',body:'资料全文'}));
  const user = userEvent.setup();
  render(<MemoryRouter><EmbeddedResearchDeliveries task={task} onChanged={vi.fn()} /></MemoryRouter>);
  await user.click(await screen.findByText('行内文档'));
  expect(await screen.findByText('资料全文')).toBeVisible();
  await user.click(screen.getByText('锚定样本'));
  expect(screen.getAllByRole('tab')).toHaveLength(2);
});

it('strips raw Markdown object URLs from left tree card summaries', async () => {
  const linked = {
    ...node,
    conclusion: '容量核对见[配置依据](/sources/4aec56f9-aa10-4c3d-9022-4a73f9ca51cb?version=v1)\n与[归档\\[说明\\]](/knowledge/doc-1)',
  };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.includes('/map') ? { ...map, nodes: [linked] } : task));
  render(<MemoryRouter initialEntries={['/research/task/map']}><Routes>
    <Route path="/research/:taskId/map" element={<ResearchMapPage />} />
  </Routes></MemoryRouter>);
  const tree = await screen.findByRole('region', { name: '研发地图' });
  expect(within(tree).getByText('容量核对见配置依据 与归档[说明]')).toBeVisible();
  expect(tree.textContent).not.toContain('/sources/');
  expect(tree.textContent).not.toContain('/knowledge/');
});

it('filters retired evidence from delivery counts, UI, and exported Markdown while keeping active excerpts previewable', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/deliveries')) {
      return Response.json({
        items: [{
          id: 'd-mixed',
          status: 'accepted',
          drain_state: 'settled',
          branch_id: 'branch',
          branch_name: 'main',
          branch_archived: false,
          source_revision_id: 'rev',
          submit_run_id: 'run-1',
          created_at: '2026-12-13',
          acceptance_commit_id: 'commit-1',
          content: {
            title: '退役证据过滤验收',
            diagnosis: '核心诊断正文',
            recommendations: '落地建议正文',
            limitations: '',
            materials: [{ source_id: 's1', source_version_id: 'sv1', title: '锚定样本' }],
          },
          evidence: [
            { id: 'exp-1', title: '实验回执摘要', quote: 'RRF 命中率提升 12%', available: true, url: '/research/task/evidence/exp-1' },
            { id: 'old-1', title: undefined, quote: '', available: false, url: null },
            { id: 'old-2', title: undefined, quote: '', available: false, url: null },
          ],
          blockers: [],
        }],
      });
    }
    if (url === '/api/research-tasks/task/evidence/exp-1') {
      return Response.json({ kind: 'experiment', title: '实验回执摘要', text: '实验完整正文输出', start: 0, end: 8, offset_unit: 'characters' });
    }
    return Response.json({});
  }));
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText');
  render(<MemoryRouter><EmbeddedResearchDeliveries task={task} onChanged={vi.fn()} /></MemoryRouter>);

  expect(await screen.findByText(/1 条证据摘录/)).toBeVisible();
  expect(screen.queryByText(/3 条证据摘录/)).not.toBeInTheDocument();
  expect(screen.queryByText(/原依据无法读取/)).not.toBeInTheDocument();
  expect(screen.queryByText(/打开固定证据/)).not.toBeInTheDocument();

  const excerptBtn = screen.getByRole('button', { name: /实验回执摘要.*1 条/ });
  expect(excerptBtn).toBeEnabled();
  await user.click(excerptBtn);
  expect(await screen.findByText('实验完整正文输出')).toBeVisible();

  await user.click(screen.getByRole('button', { name: '复制 Markdown' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const copied = writeText.mock.calls[0][0];
  expect(copied).toContain('[实验回执摘要](/research/task/evidence/exp-1)');
  expect(copied).not.toContain('原依据不可读取');
});

it('filters retired evidence from commit map, snapshot diff, and cross-branch adoption views', () => {
  const activeExcerpt = {
    id: 'exp-1',
    title: '实验回执摘要',
    quote: '命中率提升',
    available: true,
    url: '/research/task/evidence/exp-1',
  };
  const retired = {
    id: 'old-ev-1',
    title: undefined,
    quote: '',
    available: false,
    url: null,
  };
  const mixedNode = { ...node, evidence: [activeExcerpt, retired] };
  const mixedMap: ResearchMap = { ...map, nodes: [mixedNode] };
  const diff: MapComparison = {
    before: { ...map, revision_id: 'rev-1', number: 1, nodes: [{ ...mixedNode, conclusion: '旧结论' }] },
    after: { ...map, revision_id: 'rev-2', number: 2, nodes: [{ ...mixedNode, conclusion: '新结论' }] },
    changes: [{ id: mixedNode.id, types: ['conclusion'] }],
  };
  const groups = buildDiffGroups({ map: diff, brief_diff: [], assets: [] });
  const adoption: AdoptionPreview = {
    source_revision_id: 'rev-2',
    target_revision_id: 'rev-1',
    node_id: mixedNode.id,
    before: { ...mixedNode, conclusion: '旧结论' },
    after: { ...mixedNode, conclusion: '新结论' },
    preview_hash: 'h1',
    evidence: [activeExcerpt, retired],
  };

  render(
    <MemoryRouter>
      <div data-testid="commit-map">
        <ResearchCommitMap map={mixedMap} taskTitle={task.title} />
      </div>
      <div data-testid="snapshot-diff">
        <SplitDiff groups={groups} onlyChanges />
      </div>
      <div data-testid="adoption-details">
        <AdoptionDetails preview={adoption} />
      </div>
    </MemoryRouter>,
  );

  for (const testId of ['commit-map', 'snapshot-diff', 'adoption-details']) {
    const scope = within(screen.getByTestId(testId));
    expect(scope.queryByText(/固定证据暂不可读取/)).not.toBeInTheDocument();
    expect(scope.queryByText(/原依据无法读取/)).not.toBeInTheDocument();
    const links = scope.getAllByRole('link', { name: '实验回执摘要' });
    expect(links.length).toBeGreaterThanOrEqual(1);
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/research/task/evidence/exp-1');
    }
  }
});

it('disables both restart buttons with clear title reasons when accepted delivery cannot restart yet', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    items: [{
      id: 'd-acc',
      status: 'accepted',
      drain_state: 'settled',
      branch_id: 'branch',
      branch_name: 'main',
      branch_archived: false,
      source_revision_id: 'rev',
      submit_run_id: 'run-1',
      created_at: '2026-12-13',
      acceptance_commit_id: 'commit-1',
      content: { title: '阶段验收成果', diagnosis: '诊断', recommendations: '建议', limitations: '', materials: [] },
      evidence: [],
      blockers: [],
    }],
  })));

  const { rerender } = render(
    <MemoryRouter>
      <EmbeddedResearchDeliveries task={{ ...task, status: 'open' }} onChanged={vi.fn()} />
    </MemoryRouter>,
  );

  const expectedOpenReason = '当前研发任务仍在进行中，仅在任务结案后可基于验收里程碑开启新一轮';
  const topBtn = await screen.findByRole('button', { name: '基于本次验收开启新一轮' });
  const bottomBtn = screen.getByRole('button', { name: '基于本次验收开启新一轮研发' });
  expect(topBtn).toBeDisabled();
  expect(bottomBtn).toBeDisabled();
  expect(topBtn).toHaveAttribute('title', expectedOpenReason);
  expect(bottomBtn).toHaveAttribute('title', expectedOpenReason);

  rerender(
    <MemoryRouter>
      <EmbeddedResearchDeliveries task={{ ...task, status: 'completed', home_conversation_id: null }} onChanged={vi.fn()} />
    </MemoryRouter>,
  );
  const expectedMissingReason = '缺少验收里程碑提交或主会话记录，无法开启新一轮';
  expect(topBtn).toBeDisabled();
  expect(bottomBtn).toBeDisabled();
  expect(topBtn).toHaveAttribute('title', expectedMissingReason);
  expect(bottomBtn).toHaveAttribute('title', expectedMissingReason);

  rerender(
    <MemoryRouter>
      <EmbeddedResearchDeliveries task={{ ...task, status: 'completed' }} onChanged={vi.fn()} />
    </MemoryRouter>,
  );
  expect(topBtn).toBeEnabled();
  expect(bottomBtn).toBeEnabled();
  expect(topBtn).not.toHaveAttribute('title');
  expect(bottomBtn).not.toHaveAttribute('title');
});
