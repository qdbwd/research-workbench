import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Markdown } from '../../shared/ui/components';
import { ChatCitationLink, clearEvidencePreviewCache } from '../../shared/ui/EvidenceLink';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';

afterEach(() => { cleanup(); clearEvidencePreviewCache(); vi.unstubAllGlobals(); });

it('caches fetched citation titles and follows changes of evidence identity', async () => {
  const fetch = vi.fn(async (url: string) => Response.json({ title: url.endsWith('/a') ? '引用 A' : '引用 B' }));
  const open = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const view = (id: string) => <ChatCitationLink id={id} onOpenEvidence={open}>citation</ChatCitationLink>;
  const { rerender, unmount } = render(view('a'));
  expect(await screen.findByRole('link', { name: '引用 A' })).toBeVisible();
  rerender(view('b'));
  expect(screen.queryByText('引用 A')).not.toBeInTheDocument();
  expect(await screen.findByRole('link', { name: '引用 B' })).toBeVisible();
  unmount();
  render(view('a'));
  expect(screen.getByRole('link', { name: '引用 A' })).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('resolves a bare citation to its fixed title and hides only an incomplete streaming fragment', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ title: '固定压测报告' })));
  const view = (text: string) => <MemoryRouter><Markdown text={text} streaming onOpenEvidence={vi.fn()} /></MemoryRouter>;
  const { rerender } = render(view('核对 [citation](/api/evidence/test-id)，正在写 [citation:pending'));
  expect(await screen.findByRole('link', { name: '固定压测报告' })).toBeVisible();
  expect(screen.queryByText(/citation:pending/)).not.toBeInTheDocument();
  rerender(view('核对完成 [citation](/api/evidence/part'));
  expect(screen.queryByText(/api\/evidence\/part/)).not.toBeInTheDocument();
  rerender(view('字面量 ' + String.fromCharCode(96) + '[citation:pending' + String.fromCharCode(96)));
  expect(screen.getByText('[citation:pending')).toBeVisible();
});

it('opens the output card lazily once and links to frozen delivery, research node, brief and draft', async () => {
  const fetch = vi.fn(async (url: string) => url === '/api/evidence/evidence-1'
    ? Response.json({ title: '网关压测样本' }) : Response.json({
    drafts: [{ id: 'draft-1', title: '可审知识草稿', status: 'draft' }], deliveries: [],
    research_changes: {
      task_id: 'task-1', branch_name: 'main',
      delivery: { id: 'delivery-1', title: '固定成果', status: 'submitted', diagnosis_excerpt: '**需验证网关超时边界**。参见 [citation](/api/evidence/evidence-1)。' },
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
  expect(await card.findByRole('link', { name: '网关压测样本' })).toBeVisible();
  await user.click(card.getByRole('button', { name: '收起简摘' }));
  expect(card.queryByText('需验证网关超时边界')).not.toBeInTheDocument();
  expect(card.getByRole('link', { name: /阈值是多少/ })).toHaveAttribute('href', '/research/task-1?tab=map&node=node-1');
  expect(card.getByRole('link', { name: '查看简报 ↗' })).toHaveAttribute('href', '/research/task-1');
  expect(card.getByRole('link', { name: '审阅草稿 ↗' })).toHaveAttribute('href', '/knowledge/reviews/draft-1');
  await user.click(card.getByRole('button', { name: '收起' }));
  expect(card.queryByRole('link', { name: '审阅草稿 ↗' })).not.toBeInTheDocument();
  await user.click(card.getByRole('button', { name: '展开' }));
  expect(fetch.mock.calls.filter(([url]) => url === '/api/runs/run-1/summary')).toHaveLength(1);
  expect(fetch).toHaveBeenCalledWith('/api/runs/run-1/summary', expect.anything());
});
