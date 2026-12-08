import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { ResearchTask } from './api';
import { ResearchAutonomy } from './ResearchAutonomy';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sampleTask: ResearchTask = {
  id: 'task-1',
  title: '排查检索重排问题',
  status: 'open',
  home_conversation_id: 'conv-1',
  control_version: 2,
  main_branch_id: 'branch-1',
  write_branch_id: 'branch-1',
  write_branch_name: 'main',
  write_version: 1,
  created_at: '2026-11-24T09:00:00Z',
  head: {
    id: 'rev-1',
    branch_id: 'branch-1',
    parent_revision_id: null,
    number: 1,
    reason: 'start',
    created_at: '2026-11-24T09:00:00Z',
    state: {
      phase: 'investigation',
      active_capabilities: ['technical_research'],
      capability_override: null,
      brief: {
        goal: '定位旧版本规程被召回的原因',
        scope: '试点失败记录与规程',
        constraints: '',
        acceptance_criteria: '',
        key_decisions: '',
        blockers: '',
        next_action: '',
      },
      material_refs: [],
    },
  },
};

it('launches autonomous research with intuitive preset and web toggle without manual number entry', async () => {
  const submissions: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      submissions.push(JSON.parse(String(options.body)));
      return Response.json({ task: sampleTask, permit: null });
    }
    return Response.json(null);
  });

  const user = userEvent.setup();
  const onChanged = vi.fn();
  render(
    <MemoryRouter>
      <ResearchAutonomy task={sampleTask} onChanged={onChanged} />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: '自主推进' }));
  await screen.findByText('定位旧版本规程被召回的原因');
  const expand = screen.getByRole('button', { name: '展开全文' });
  expect(expand).toHaveAttribute('aria-expanded', 'false');
  await user.click(expand);
  expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText(/试点失败记录与规程/)).toBeVisible();
  expect(screen.getByRole('radio', { name: /标准研发/ })).toBeChecked();

  // 切换到“深度推进”并开启联网搜索，无需手填 4 个数字
  await user.click(screen.getByRole('radio', { name: /深度推进/ }));
  const web = screen.getByRole('switch', { name: '允许联网搜索' });
  expect(web).toHaveAttribute('aria-checked', 'false');
  await user.click(web);
  expect(web).toHaveAttribute('aria-checked', 'true');
  await user.click(screen.getByText(/查看或调整安全上限/));
  expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
  await user.click(screen.getByRole('button', { name: '开始自主推进' }));

  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({
    action: 'grant',
    budgets: {
      model_requests: 100,
      tool_calls: 300,
      searches: 12,
      active_seconds: 2400,
    },
  });
});


it('renders five workbench tabs and the active stage with a return-aware back link', async () => {
  const { Route, Routes } = await import('react-router-dom');
  const { ResearchPage } = await import('./ResearchPage');

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/research-tasks/task-1') return Response.json(sampleTask);
      if (url.includes('/revisions')) return Response.json({ items: [], next_before: null });
      if (url.includes('/map')) {
        return Response.json({ revision_id: 'rev-1', number: 1, nodes: [] });
      }
      if (url.includes('/experiments')) return Response.json({ enabled: false, items: [] });
      if (url.includes('/deliveries')) return Response.json({ items: [] });
      if (url.includes('/branches')) return Response.json({ items: [] });
      return Response.json({ items: [] });
    }),
  );

  const user = userEvent.setup();
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/research/task-1',
          state: { returnTo: '/research', returnLabel: '返回研发工作台' },
        },
      ]}
    >
      <Routes>
        <Route path="/research/:taskId" element={<ResearchPage />} />
      </Routes>
    </MemoryRouter>,
  );

  // 显性展示当前阶段，返回入口继续使用来路。
  expect(await screen.findByRole('heading', { name: '排查检索重排问题' })).toBeVisible();
  expect(screen.getByRole('button', { name: /调研拆解/ })).toHaveAttribute('aria-current', 'step');
  const backLink = screen.getByRole('link', { name: '返回研发工作台' });
  expect(backLink).toHaveAttribute('href', '/research');
  await user.click(screen.getByRole('button', { name: '分支会话' }));
  expect(await screen.findByRole('menuitem', { name: '前往当前活跃会话' })).toHaveAttribute('href', '/chat/conv-1');
  await user.keyboard('{Escape}');

  // 同页 5-Tab 瞬时切换（无需页面跳转）
  await user.click(screen.getByRole('tab', { name: '研究地图' }));
  expect(screen.getByRole('tab', { name: '研究地图' })).toHaveAttribute('aria-selected', 'true');

  await user.click(screen.getByRole('tab', { name: '独立实验' }));
  expect(await screen.findByText('本任务尚无实验提案。')).toBeVisible();

  await user.click(screen.getByRole('tab', { name: '研发成果' }));
  expect(await screen.findByText('等待阶段研发成果提交')).toBeVisible();
});
