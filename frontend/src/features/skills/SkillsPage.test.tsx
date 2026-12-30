import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SkillsPage } from './SkillsPage';

const skill = {
  name: 'example',
  display_name: '可复查方法',
  summary: '先固定证据，再完成核对。',
  description: '表格核对',
  enabled: true,
  available: true,
  revision: 1,
  policy_revision: 1,
  managed: true,
  protection_level: 'normal',
  archived_at: null as string | null,
  telemetry: {
    load_count: 5,
    success_run_count: 4,
    failed_run_count: 1,
    correction_count: 1,
    last_used_at: '2026-11-24T12:00:00Z',
  },
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows telemetry and honors lock and archive controls', async () => {
  let row = { ...skill };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'PATCH' || options?.method === 'POST') {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        row = { ...row, revision: row.revision + 1 };
        if (url.endsWith('/protection')) row.protection_level = body.protection_level;
        if (url.endsWith('/archive')) row.archived_at = '2026-11-25T00:00:00Z';
        if (url.endsWith('/unarchive')) row.archived_at = null;
        return Response.json(row);
      }
      if (url.startsWith('/api/skills'))
        return Response.json(row.archived_at && !url.includes('true') ? [] : [row]);
      return Response.json([]);
    }),
  );
  render(
    <MemoryRouter>
      <SkillsPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/读取 5 次 · 成功 4 · 失败 1/)).toBeVisible();
  await userEvent.click(screen.getByRole('button',{name:'更多操作'}));
  await userEvent.click(screen.getByRole('button', { name: '固定技能' }));
  expect(await screen.findByText(/已固定/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '锁定技能' }));
  expect(await screen.findByText(/已锁定/)).toBeVisible();
  expect(screen.getByRole('button', { name: '更新' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '移除' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '归档' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: '解锁技能' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '归档' })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: '归档' }));
  await waitFor(() =>
    expect(screen.queryByRole('article', { name: '可复查方法' })).not.toBeInTheDocument(),
  );
  await userEvent.click(screen.getByRole('checkbox', { name: '显示已归档' }));
  expect(await screen.findByText('已归档')).toBeVisible();
  expect(screen.getByRole('button', { name: /^停用$/ })).toBeDisabled();
  await userEvent.click(screen.getByRole('button',{name:'更多操作'}));
  await userEvent.click(screen.getByRole('button', { name: '恢复归档' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '归档' })).toBeEnabled());
  expect(writes).toEqual([
    { expected_revision: 1, protection_level: 'pinned' },
    { expected_revision: 2, protection_level: 'locked' },
    { expected_revision: 3, protection_level: 'normal' },
    { expected_revision: 4 },
    { expected_revision: 5 },
  ]);
});

it('links directly to the unified skill review center with pending count and removes legacy modals', async () => {
  const change = {
    id: 'change-a',
    action: 'patch',
    conversation_id: 'source',
    target_id: skill.name,
    review_state: 'pending_review',
    created_at: '2026-11-25T05:00:00Z',
    diff_summary: { unified_diff: '--- SKILL.md\n+++ SKILL.md\n-原方法\n+新的方法' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/api/evolution/changes')) return Response.json([change]);
      return Response.json(url.startsWith('/api/skills') ? [skill] : []);
    }),
  );
  render(
    <MemoryRouter>
      <SkillsPage />
    </MemoryRouter>,
  );
  const reviewLink = await screen.findByRole('link', { name: /查看技能复盘/ });
  expect(reviewLink).toHaveAttribute('href', '/memories?tab=review&kind=skill');
  expect(reviewLink).toHaveTextContent('1');
  expect(screen.queryByRole('button', { name: '技能进化与整理' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '方法改进提案' })).not.toBeInTheDocument();
});
