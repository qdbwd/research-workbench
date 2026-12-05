import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { DockQuestion } from './DockPromptOverlay';
import { testTurn } from './testSnapshot';
import { TurnView } from './TurnView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('withholds the finished footer during approval and retains the stop reason for unknown execution', () => {
  const renderTurn = (outcome: string, stop_reason: string) => <MemoryRouter><TurnView
    turn={testTurn({ id: 'run', status: 'interrupted', outcome: { kind: outcome }, stop_reason })}
    anchor={null} onOpenEvidence={() => {}} onFork={async () => {}} forkBusy={false} /></MemoryRouter>;
  const view = render(renderTurn('waiting_approval', '尚未批准'));
  expect(screen.getByText('等待你的确认')).toBeVisible();
  expect(screen.queryByRole('link', { name: '任务详情' })).not.toBeInTheDocument();

  view.rerender(renderTurn('execution_unknown', '命令执行结果未知，请查看任务详情。'));
  expect(screen.getByText('命令执行结果未知，请查看任务详情。')).toBeVisible();
  expect(screen.getByRole('link', { name: '任务详情' })).toHaveAttribute('href', '/runs/run');
});

it.each([
  ['budget_exhausted', '预算已用尽', '模型调用次数已达上限。'],
  ['failed', '执行失败', '模型返回了不可恢复的错误。'],
])('exposes the %s status and stop reason', (status, label, reason) => {
  render(<MemoryRouter><TurnView turn={testTurn({ id: 'stopped', status, stop_reason: reason })}
    anchor={null} onOpenEvidence={() => {}} onFork={async () => {}} forkBusy={false} /></MemoryRouter>);
  expect(screen.getByText(label)).toBeVisible();
  expect(screen.getByText(reason)).toBeVisible();
});

it('focuses the always-visible free answer when clicking its number and guards IME Enter', async () => {
  const fetcher = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetcher);
  const onResolved = vi.fn();
  const user = userEvent.setup();
  render(<DockQuestion question={{ id: 'question', run_id: 'run', revision: 1,
    request: { question: '需要怎样的读者范围？', options: ['初学者'] } }} paused={false} resolved={onResolved} />);
  const input = screen.getByRole('textbox', { name: '自定义回答' });
  await user.click(screen.getByText('2.'));
  expect(input).toHaveFocus();
  await user.type(input, '同时兼顾两类读者');
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false);
  expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenCalledOnce();
});
