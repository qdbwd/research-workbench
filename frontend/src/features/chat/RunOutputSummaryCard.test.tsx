import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps the complete output summary in a tooltip and reserves one row for the controls', () => {
  render(<MemoryRouter><RunOutputSummaryCard runId="run-1" counts={{
    drafts: 1, deliveries: 0, captured_sources: 0, research_map_updates: 1, research_focus_updates: 1,
    research_deliveries: 1, research_experiments: 0, total: 4,
  }} /></MemoryRouter>);
  const card = within(screen.getByRole('region', { name: '本次产出与变更' }));
  const labels = '1 份研发成果 · 1 项地图变更 · 1 项简报与阶段更新 · 1 份知识草稿';
  const summary = card.getByTitle(labels);
  expect(summary).toHaveTextContent(labels);
  expect(summary).toHaveClass('min-w-0', 'flex-1', 'truncate');
  expect(card.getByRole('button', { name: '本次产出与变更' })).toHaveClass('shrink-0');
  const controls = card.getByRole('button', { name: '展开' }).parentElement;
  expect(controls).toContainElement(card.getByRole('link', { name: '任务详情' }));
  expect(controls).toHaveClass('flex', 'shrink-0');
  expect(controls?.parentElement).toBe(summary.parentElement?.parentElement);
  for (const group of [summary.parentElement, controls, controls?.parentElement]) {
    expect(group).toHaveClass('flex');
    if(group === controls?.parentElement) expect(group).toHaveClass('flex-wrap');
    else expect(group).not.toHaveClass('flex-wrap');
  }
});

it('opens the output card lazily once and links to frozen delivery, research node, brief and draft', async () => {
  const fetch = vi.fn(async () => Response.json({
    drafts: [{ id: 'draft-1', title: '可审知识草稿', status: 'draft' }], deliveries: [],
    research_changes: {
      task_id: 'task-1', branch_name: 'main',
      delivery: {
        id: 'delivery-1',
        title: '固定成果',
        status: 'submitted',
        diagnosis_excerpt: '**需验证网关超时边界**。参见 [网关压测样本](/sources/src-1?version=ver-1)。',
      },
      map_updates: [{ revision_id: 'rev-4', node_id: 'node-1', question: '阈值是多少？', action: 'save', status: 'investigating' }],
      focus_updates: [{ revision_id: 'rev-3', phase: 'validation', filled_brief_fields: ['scope'] }],
      experiments: [],
    },
  }));
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  render(<MemoryRouter><RunOutputSummaryCard runId="run-1" counts={{
    drafts: 1, deliveries: 0, captured_sources: 0, research_map_updates: 1, research_focus_updates: 1,
    research_deliveries: 1, research_experiments: 0, total: 4,
  }} /></MemoryRouter>);
  const card = within(screen.getByRole('region', { name: '本次产出与变更' }));
  expect(fetch).not.toHaveBeenCalled();
  expect(card.getByRole('link', { name: '任务详情' })).toHaveAttribute('href', '/runs/run-1');
  await user.click(card.getByRole('button', { name: '展开' }));
  expect(await card.findByText('待验收成果')).toHaveClass('bg-[#fef3c7]');
  expect(await card.findByRole('link', { name: '查看并验收 ↗' })).toHaveAttribute('href', '/research/task-1?tab=deliveries&delivery=delivery-1');
  expect(card.queryByText('需验证网关超时边界')).not.toBeInTheDocument();
  await user.click(card.getByRole('button', { name: '预览简摘' }));
  expect(card.getByText('需验证网关超时边界', { selector: 'strong' })).toBeVisible();
  expect(card.getByRole('link', { name: '网关压测样本' })).toHaveAttribute('href', '/sources/src-1?version=ver-1');
  await user.click(card.getByRole('button', { name: '收起简摘' }));
  expect(card.queryByText('需验证网关超时边界')).not.toBeInTheDocument();
  expect(card.getByRole('link', { name: /阈值是多少/ })).toHaveAttribute('href', '/research/task-1?tab=map&node=node-1');
  expect(card.getByRole('link', { name: '查看简报 ↗' })).toHaveAttribute('href', '/research/task-1');
  expect(card.getByRole('link', { name: '审阅草稿 ↗' })).toHaveAttribute('href', '/knowledge/reviews/draft-1');
  await user.click(card.getByRole('button', { name: '收起' }));
  expect(card.queryByRole('link', { name: '审阅草稿 ↗' })).not.toBeInTheDocument();
  await user.click(card.getByRole('button', { name: '展开' }));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/api/runs/run-1/summary', expect.anything());
});
