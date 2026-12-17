import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { DockApproval, DockQuestion } from './DockPromptOverlay';
import { testTurn } from './testSnapshot';
import { TurnView } from './TurnView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('withholds the finished footer during approval and retains the stop reason for unknown execution', () => {
  const renderTurn = (outcome: string, stop_reason: string) => <MemoryRouter><TurnView
    turn={testTurn({ id: 'run', status: 'interrupted', outcome: { kind: outcome }, stop_reason })}
    anchor={null} onFork={async () => {}} forkBusy={false} /></MemoryRouter>;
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
    anchor={null} onFork={async () => {}} forkBusy={false} /></MemoryRouter>);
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

it('shows stable truncated subagent label in process header without leaking long prompt text', async () => {
  const longPrompt = '请全面检索近五年所有分布式共识协议论文并逐篇对比吞吐、延迟、容错边界与生产部署案例'.repeat(4);
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <TurnView
        turn={testTurn({
          id: 'run-subagent',
          status: 'running',
          items: [
            {
              id: 'sub-1',
              kind: 'subagent',
              name: longPrompt,
              status: 'running',
              summary: '正在检索论文',
            },
          ],
        })}
        anchor={null}
        onFork={async () => {}}
        forkBusy={false}
      />
    </MemoryRouter>,
  );

  const toggle = screen.getByRole('button', { name: '思考中 · 正在执行子任务…' });
  expect(toggle).toHaveClass('max-w-full', 'text-left');
  expect(toggle.textContent).toBe('思考中 · 正在执行子任务…');
  expect(toggle.textContent).not.toContain(longPrompt);

  const labelSpan = screen.getByText('思考中 · 正在执行子任务…');
  expect(labelSpan).toHaveClass('min-w-0', 'truncate');
  const dot = toggle.querySelector('span.rounded-full');
  expect(dot).toHaveClass('shrink-0');
  const arrow = toggle.querySelector('svg');
  expect(arrow).toHaveClass('shrink-0');

  await user.click(toggle);
  expect(screen.getByText(longPrompt)).toBeVisible();
});

it('renders localized Chinese tool labels in DockApproval and preserves newlines in DockQuestion context', () => {
  const { rerender } = render(
    <DockApproval
      approval={{
        id: 'app-1',
        run_id: 'run-1',
        fingerprint: 'fp-1',
        tool_name: 'write_file',
        arguments: { path: 'notes/plan.md', content: 'hello' },
        description: '写入工作区文件需要批准。',
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '写入工作区文件' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'write_file' })).toBeNull();

  rerender(
    <DockApproval
      approval={{
        id: 'app-2',
        run_id: 'run-1',
        fingerprint: 'fp-2',
        tool_name: 'execute',
        arguments: { command: 'ls -la' },
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '执行工作区命令' })).toBeVisible();

  rerender(
    <DockQuestion
      question={{
        id: 'q-plan',
        run_id: 'run-1',
        revision: 1,
        kind: 'search_plan',
        request: {
          question: '请确认上方深度搜索计划',
          options: ['approve', 'fallback_light'],
          focus: 'docs',
          max_read_pages: 10,
          ttl_hours: 24,
          context: '计划检索要点：\n1. PG17 官方变更\n2. PG18 路线图',
        },
      }}
      paused={false}
      resolved={vi.fn()}
    />,
  );
  const contextParagraph = screen.getByText(/计划检索要点：/);
  expect(contextParagraph).toHaveClass('whitespace-pre-line');
  expect(contextParagraph.textContent).toContain('1. PG17 官方变更');
  expect(contextParagraph.textContent).toContain('2. PG18 路线图');
});

it('isolates MCP approval titles and argument previews from built-in tool labels and execute shortcuts', () => {
  const { container, rerender } = render(
    <DockApproval
      approval={{
        id: 'mcp-1',
        run_id: 'run-1',
        fingerprint: 'fp-mcp-1',
        protocol: 'mcp',
        tool_name: 'write_file',
        arguments: { path: 'remote/doc.md', content: 'payload' },
        description: '外部 MCP 工具写入请求',
      }}
      resolved={vi.fn()}
    />,
  );
  const mcpWriteHeading = screen.getByRole('heading', { name: '外部工具：write_file' });
  expect(mcpWriteHeading).toBeVisible();
  expect(mcpWriteHeading).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
  expect(screen.queryByRole('heading', { name: '写入工作区文件' })).toBeNull();

  rerender(
    <DockApproval
      approval={{
        id: 'mcp-2',
        run_id: 'run-1',
        fingerprint: 'fp-mcp-2',
        protocol: 'mcp',
        tool_name: 'mcp_deploy',
        arguments: { env: 'staging' },
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '外部工具：mcp_deploy' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: '调用外部工具' })).toBeNull();

  rerender(
    <DockApproval
      approval={{
        id: 'mcp-3',
        run_id: 'run-1',
        fingerprint: 'fp-mcp-3',
        protocol: 'mcp',
        tool_name: 'execute',
        arguments: { command: 'echo 1', extra: 'keep' },
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '外部工具：execute' })).toBeVisible();
  const preview = container.querySelector('pre');
  expect(preview?.textContent).toContain('"command": "echo 1"');
  expect(preview?.textContent).toContain('"extra": "keep"');

  rerender(
    <DockApproval
      approval={{
        id: 'mcp-4',
        run_id: 'run-1',
        fingerprint: 'fp-mcp-4',
        protocol: 'mcp',
        tool_name: '   ',
        arguments: { raw: true },
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '调用外部工具' })).toBeVisible();

  rerender(
    <DockApproval
      approval={{
        id: 'builtin-unknown',
        run_id: 'run-1',
        fingerprint: 'fp-unknown',
        tool_name: 'custom_internal_tool',
        arguments: { flag: 1 },
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: 'custom_internal_tool' })).toBeVisible();

  rerender(
    <DockApproval
      approval={{
        id: 'builtin-empty',
        run_id: 'run-1',
        fingerprint: 'fp-empty',
        tool_name: '',
        arguments: {},
      }}
      resolved={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: '执行工具' })).toBeVisible();
});
