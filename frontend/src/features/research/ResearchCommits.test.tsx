import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ResearchCommits } from './ResearchCommits';
import { buildDiffGroups, SplitDiff } from './ResearchSnapshot';
import type { ResearchTask } from './api';
import type { ResearchNode } from './mapApi';

const revision: ResearchTask['head'] = {
  id: 'rev', number: 2, parent_revision_id: 'first', branch_id: 'main', created_at: '2026-12-02', reason: '保存',
  state: { phase: 'investigation', brief: { goal: '核对网关', scope: '原有服务', constraints: '', acceptance_criteria: '', key_decisions: '', blockers: '', next_action: '' } },
};
const task: ResearchTask = {
  id: 'task', title: '核对网关', status: 'open', control_version: 4, main_branch_id: 'main',
  home_conversation_id: 'chat', created_at: '2026-12-02', head: revision,
};
const node: ResearchNode = {
  id: 'question', question: '固定议题', parent_id: null, status: 'resolved', required: true,
  criteria: '', conclusion: '固定结论', reason: '', details: '', evidence_ids: [], related: [], evidence: [],
};
const snapshot = {
  revision, map: { nodes: [node], revision_id: 'rev', number: 2 }, experiment_refs: [],
  experiments: [], knowledge_refs: [], deliveries: [],
  material_refs: [{ source_id: 's', source_version_id: 'sv', title: '固定手册' }],
};
const first = { id: 'commit-main', branch_id: 'main', number: 1, short_hash: 'abc1234', message: '固定基线', created_at: '2026-12-02', snapshot };
const second = { ...first, id: 'commit-alt', branch_id: 'alt', short_hash: 'def5678', message: '备选方案' };
const branches = [
  { id: 'main', name: 'main', head: revision, latest_commit_id: first.id, commits: [first] },
  { id: 'alt', name: '备选', head: revision, latest_commit_id: second.id, commits: [second] },
];
const difference = {
  map: { before: snapshot.map, after: snapshot.map, changes: [] },
  brief_changed: true, brief_diff: [{ field: 'scope', label: '范围', before: '原有服务', after: '新增服务' }],
  assets: [], experiments: [], materials: [], knowledge: [], deliveries: [],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function scenario(dirty: boolean, initial = task) {
  const fork = { id: 'fresh', name: '未使用分叉', head: { ...revision, id: 'fork-rev', number: 1, branch_id: 'fresh' },
    fork_commit_id: first.id, latest_commit_id: null, commits: [] };
  const archived = { ...fork, id: 'archived', name: '归档分叉', archived_at: '2026-12-02' };
  const branchList = [...branches, fork, archived];
  const onRefresh = vi.fn();
  const onChanged = vi.fn();
  const view = (current: ResearchTask) => <MemoryRouter>
    <ResearchCommits task={current} onChanged={onChanged} onRefresh={onRefresh} />
  </MemoryRouter>;
  const previous = new URLSearchParams();
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      if (url.endsWith('/alt/delete')) return Response.json({ id: 'alt', task_id: task.id, deleted: true });
      if (url.endsWith('/conversation/bind')) return Response.json(
        { task: initial, conversation: { id: 'new', title: '新会话' } },
      );
      return Response.json(url.endsWith('/restore') ? task : first);
    }
    if (url.endsWith('/branches')) return Response.json({ items: branchList });
    if (url.endsWith('/working-diff')) return Response.json({ has_changes: dirty, base_commit_id: first.id, base_short_hash: first.short_hash, difference });
    if (url.endsWith('/commit-preview')) return Response.json({ has_changes: dirty, auto_message: '快照：更新 1 项简报', preview_hash: 'preview', difference, snapshot });
    if (url.endsWith('/commits')) return Response.json({ items: [first] });
    if (url.includes('/commit-comparison?')) {
      const refs = new URL(url, 'http://localhost').searchParams;
      const side = (id: string | null) => ({ id, commit_id: id?.startsWith('head:') ? null : id, snapshot });
      refs.forEach((value, key) => previous.set(key, value));
      return Response.json({ ...difference, before: side(refs.get('before')), after: side(refs.get('after')) });
    }
    return Response.json(first);
  });
  vi.stubGlobal('fetch', fetch);
  const { rerender } = render(view(initial));
  return { fetch, onChanged, onRefresh, previous, update: (current: ResearchTask) => rerender(view(current)), user: userEvent.setup() };
}

it('shows a clean working tree and disables sealing a duplicate snapshot', async () => {
  const { fetch } = scenario(false);
  await screen.findByText('✓ 工作区干净');
  expect(screen.getByRole('button', { name: '提交当前变更' })).toBeDisabled();
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/commit-preview'))).toBe(false);
});

it('seals with an empty message and the server-generated summary preview', async () => {
  const { fetch, user } = scenario(true);
  const seal = await screen.findByRole('button', { name: '提交当前变更' });
  await waitFor(() => expect(seal).toBeEnabled());
  await user.click(seal);
  const dialog = within(screen.getByRole('dialog', { name: '提交当前变更（Commit）' }));
  const confirm = dialog.getByRole('button', { name: '确认提交' });
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(dialog.getByPlaceholderText(/快照：更新 1 项简报/)).toHaveValue('');
  await user.click(confirm);
  await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/commits$/), expect.objectContaining({
    method: 'POST', body: expect.stringContaining('"message":""'),
  })));
});

it('restores the working tree against the viewed head and control version', async () => {
  const { fetch, onChanged, user } = scenario(true);
  await user.click(await screen.findByRole('button', { name: /丢弃未提交改动/ }));
  const dialog = within(screen.getByRole('dialog', { name: '丢弃未提交改动' }));
  await user.click(dialog.getByRole('button', { name: '确认丢弃' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(task));
  const [url, options] = fetch.mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(url).toBe('/api/research-tasks/task/branches/main/restore');
  expect(JSON.parse(String(options?.body))).toEqual({ operation_id: expect.any(String), expected_revision_id: 'rev', expected_control_version: 4, commit_id: null });
});

it('offers both HEADs and snapshots on either side, swaps them, and shows unchanged rows on request', async () => {
  const { previous, user } = scenario(true);
  await user.click(await screen.findByRole('button', { name: /全分支 A\/B 对比/ }));
  const left = screen.getByRole('combobox', { name: '左侧版本' });
  const right = screen.getByRole('combobox', { name: '右侧版本' });
  await user.click(screen.getByRole('combobox', { name: '左侧分支' }));
  expect(screen.getByRole('group', { name: '已归档分支 · 只读' })).toBeVisible();
  await user.click(screen.getByRole('option', { name: /^备选$/ }));
  await user.click(left);
  await user.click(screen.getByRole('option', { name: /当前工作区.*备选/ }));
  await user.click(screen.getByRole('combobox', { name: '右侧分支' }));
  await user.click(screen.getByRole('option', { name: /^main$/ }));
  await user.click(right);
  await user.click(screen.getByRole('option', { name: /abc1234.*固定基线/ }));
  const briefDiff = within(await screen.findByRole('region', { name: '① 研发简报与阶段' }));
  expect(briefDiff.getByText('备选 · HEAD')).toBeVisible();
  expect(briefDiff.getByText('main · #abc1234')).toBeVisible();
  await screen.findByText('新增服务');
  expect(screen.queryByText(/议题：固定议题/)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /查看全部/ }));
  expect(screen.getByText('议题：固定议题')).toBeVisible();
  expect(screen.getAllByText('固定手册')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: /互换/ }));
  await waitFor(() => expect(Object.fromEntries(previous)).toEqual({ before: 'commit-main', after: 'head:alt' }));
  const swapped = within(await screen.findByRole('region', { name: '① 研发简报与阶段' }));
  expect(swapped.getAllByText(/^(main · #abc1234|备选 · HEAD)$/).slice(0, 2).map((side) => side.textContent))
    .toEqual(['main · #abc1234', '备选 · HEAD']);
});

async function viewBranch(user: ReturnType<typeof userEvent.setup>, name: string) {
  const lanes = within(screen.getByRole('group', { name: '查看分支' }));
  const trigger = await lanes.findByRole('combobox', { name: '选择查看分支' });
  await waitFor(() => expect(trigger).toBeEnabled());
  await user.click(trigger);
  await user.click(screen.getByRole('option', { name: new RegExp(name) }));
}

it.each([
  { status: 'open', viewed: '备选', branchId: 'alt' },
  { status: 'paused', viewed: 'main', branchId: undefined },
  { status: 'closed', viewed: 'main', branchId: undefined },
  { status: 'completed', viewed: '未使用分叉', branchId: 'fresh' },
])('uses only the eligible branch binding for $status / $viewed', async ({ status, viewed, branchId }) => {
  const { fetch, onChanged, user } = scenario(false, { ...task, status });
  await viewBranch(user, viewed);
  await user.click(screen.getByRole('button', { name: /为此分支新开会话/ }));
  expect(screen.getByRole('dialog', { name: '放弃并新开干净会话' })).toHaveTextContent(viewed);
  await user.click(screen.getByRole('button', { name: '新开会话' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  const [, options] = fetch.mock.calls.find(([url]) => url.endsWith('/conversation/bind'))!;
  const body = JSON.parse(String(options?.body));
  expect(body).toMatchObject({ mode: 'new', expected_control_version: 4 });
  if (branchId) expect(body.branch_id).toBe(branchId);
  else expect(body).not.toHaveProperty('branch_id');
});

it('hides new conversation binding on used closed branches and on archived branches', async () => {
  const { user } = scenario(false, { ...task, status: 'closed' });
  await viewBranch(user, '备选');
  expect(screen.queryByRole('button', { name: /为此分支新开会话/ })).not.toBeInTheDocument();
  await viewBranch(user, '归档分叉');
  expect(screen.queryByRole('button', { name: /为此分支新开会话/ })).not.toBeInTheDocument();
});

it('refreshes a branch binding conflict and enables resubmission on the new control version', async () => {
  const { fetch, onRefresh, update, user } = scenario(false);
  await user.click(await screen.findByRole('button', { name: /为此分支新开会话/ }));
  fetch.mockResolvedValueOnce(Response.json({ code: 'control_conflict', detail: '任务状态已变化' }, { status: 409 }));
  const bind = screen.getByRole('button', { name: '新开会话' });
  await user.click(bind);
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  expect(bind).toBeDisabled();
  expect(screen.getByText(/任务状态已变化/)).toBeVisible();
  update({ ...task, control_version: 5 });
  expect(bind).toBeEnabled();
  expect(screen.queryByText(/任务状态已变化/)).not.toBeInTheDocument();
  await user.click(bind);
  const calls = fetch.mock.calls.filter(([url]) => url.endsWith('/conversation/bind'));
  expect(calls).toHaveLength(2);
  const [previous, next] = calls.map(([, options]) => JSON.parse(String(options?.body)));
  expect(next.expected_control_version).toBe(5);
  expect(next.operation_id).not.toBe(previous.operation_id);
});

it('keeps a changed HEAD node header free of empty adoption controls', () => {
  const left = { id: 'head:main', commit_id: null, snapshot };
  const right = { id: 'head:alt', commit_id: null, snapshot };
  const groups = buildDiffGroups({
    ...difference, map: { ...difference.map, changes: [{ id: node.id, types: ['updated'] }] },
  }, left, right, vi.fn());
  render(<MemoryRouter><SplitDiff groups={groups} onlyChanges /></MemoryRouter>);
  const header = screen.getByText('议题：固定议题').parentElement!;
  expect(header.children).toHaveLength(1);
});

it('protects main and returns to it after confirming deletion of an unused branch', async () => {
  const { user, fetch, onRefresh } = scenario(false);
  await screen.findByText('✓ 工作区干净');
  expect(screen.queryByText('删除分支')).toBeNull();
  await viewBranch(user, '备选');
  await user.click(screen.getByText('删除分支'));
  expect(screen.getByRole('dialog')).toHaveTextContent('关联的聊天记录、材料与知识库文档会保留');
  expect(onRefresh).not.toHaveBeenCalled();
  await user.click(screen.getByText('确认删除分支'));
  await screen.findByText('已删除分支「备选」。');
  expect(screen.queryByText('删除分支')).toBeNull();
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/alt\/delete$/),
    expect.objectContaining({ body: expect.stringContaining('"expected_revision_id":"rev"') }));
  expect(onRefresh).toHaveBeenCalled();
});

it('shows cancel and danger actions on branch delete and refreshes immediately on 409 branch_in_use', async () => {
  const { user, fetch, onRefresh } = scenario(false);
  await screen.findByText('✓ 工作区干净');
  await viewBranch(user, '备选');
  await user.click(screen.getByText('删除分支'));
  const dialog = within(screen.getByRole('dialog', { name: '删除分支？' }));
  expect(dialog.getByRole('button', { name: '取消' })).toHaveClass('button-secondary');
  const confirm = dialog.getByRole('button', { name: '确认删除分支' });
  expect(confirm).toHaveClass('border-danger', 'bg-danger', 'text-white');
  fetch.mockResolvedValueOnce(Response.json(
    { code: 'branch_in_use', detail: '当前写入分支不允许删除，请先切换写入分支。' },
    { status: 409 },
  ));
  await user.click(confirm);
  expect(await dialog.findByText('当前写入分支不允许删除，请先切换写入分支。')).toBeVisible();
  expect(onRefresh).toHaveBeenCalledTimes(1);
  const refreshBtn = dialog.getByRole('button', { name: '刷新后再确认' });
  expect(refreshBtn).not.toHaveClass('bg-danger');
  await user.click(dialog.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('dialog', { name: '删除分支？' })).not.toBeInTheDocument();
});

it('shows distinct plain-language notices when discarding uncommitted changes versus restoring an old commit', async () => {
  const { user } = scenario(true);
  await user.click(await screen.findByRole('button', { name: /丢弃未提交改动/ }));
  const discardDialog = within(screen.getByRole('dialog', { name: '丢弃未提交改动' }));
  await user.click(discardDialog.getByRole('button', { name: '确认丢弃' }));
  expect(await screen.findByRole('status')).toHaveTextContent('已丢弃未提交改动，工作区已回到最新提交。');

  await user.click(screen.getByRole('button', { name: /#abc1234.*固定基线/ }));
  await user.click(await screen.findByRole('button', { name: /恢复工作区到此提交/ }));
  const restoreDialog = within(screen.getByRole('dialog', { name: '恢复工作区到此提交' }));
  await user.click(restoreDialog.getByRole('button', { name: '确认恢复' }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    '已将旧提交 #abc1234 的内容恢复到当前工作区；核对下方差异后可点击「提交当前变更」固定为新提交，或点击「丢弃未提交改动」撤销。',
  );
});

it.each([
  ['completed', 'archive', '归档此分支', '归档研发分支', '确认归档'],
  ['closed', 'archive', '归档此分支', '归档研发分支', '确认归档'],
  ['completed', 'delete', '删除分支', '删除分支？', '确认删除分支'],
  ['closed', 'delete', '删除分支', '删除分支？', '确认删除分支'],
])('F4: terminal writer %s permits %s and selects main after confirmation', async (status, action, control, title, confirm) => {
  const { user, fetch, onRefresh } = scenario(false, { ...task, status, write_branch_id: 'alt' });
  await user.click(await screen.findByRole('button', { name: control }));
  const dialog = screen.getByRole('dialog', { name: title });
  expect(dialog).toHaveTextContent('将自动把任务默认入口切回 main 分支');
  expect(onRefresh).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole('button', { name: confirm }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('heading', { name: /提交历史 · main/ })).toBeVisible();
  const posts = fetch.mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0][0]).toBe('/api/research-tasks/task/branches/alt/' + action);
  expect(JSON.parse(String(posts[0][1]?.body))).toEqual({
    operation_id: expect.any(String), expected_revision_id: 'rev',
  });
});

it.each([
  ['open', 'alt'], ['paused', 'alt'], ['awaiting_acceptance', 'alt'],
  ['completed', 'main'], ['closed', 'main'],
])('F4: keeps the current %s / %s branch protected', async (status, writerId) => {
  scenario(false, { ...task, status, write_branch_id: writerId });
  await waitFor(() => expect(screen.getByRole('combobox', { name: '选择查看分支' })).toBeEnabled());
  expect(screen.queryByRole('button', { name: '归档此分支' })).toBeNull();
  expect(screen.queryByRole('button', { name: '删除分支' })).toBeNull();
});
