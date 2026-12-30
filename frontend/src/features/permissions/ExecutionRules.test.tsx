import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ExecutionRules } from './ExecutionRules';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ['git status', ['git', 'status']],
  ['["git", "status"]', ['git', 'status']],
  ['printf hello\\ ', ['printf', 'hello ']],
  [`git log --format='%h %s' "path with spaces" ''`, ['git', 'log', '--format=%h %s', 'path with spaces', '']],
])('submits command input %s as argv', async (input, argv) => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ id: 'rule' });
    return Response.json(url.endsWith('/context') ? { cwd: '.', workspace: '/workspace' } : []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><ExecutionRules /></MemoryRouter>);
  const user = userEvent.setup();
  const field = await screen.findByRole('textbox', { name: '命令参数' });
  await user.clear(field);
  await user.paste(input);
  await user.click(screen.getByRole('button', { name: '保存命令规则' }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/execution-rules', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ argv, cwd: '.', effect: 'ask', match: 'exact', conversation_id: null }),
  })));
});

it.each([['deny', '不再被自动拦截'], ['allow', '不再自动放行'], ['ask', '默认行为']])(
  'confirms %s rule with its own consequence and original revision', async (effect, warning) => {
    const enabled = effect !== 'ask';
    const requests = vi.fn(async (url: string, options?: RequestInit) => Response.json(
      url.endsWith('context') || options?.method ? {} : [
        { id: 'rule', revision: 7, effect, enabled, argv: ['git', 'status'], cwd: '/workspace' },
      ]));
    vi.stubGlobal('fetch', requests);
    render(<MemoryRouter><ExecutionRules /></MemoryRouter>);
    const remove = await screen.findByText('删除规则');
    fireEvent.click(remove);
    const deletes = () => requests.mock.calls.filter(([, options]) => options?.method === 'DELETE');
    expect(deletes()).toHaveLength(0);
    expect(screen.getByText(enabled ? '已启用' : '已停用')).toBeVisible();
    expect(screen.getByRole('region', { name: '删除命令规则？' })).toHaveTextContent(warning);
    expect(screen.getByRole('region', { name: '删除命令规则？' }).compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByText('取消'));
    await waitFor(()=>expect(remove).toHaveFocus());
    expect(deletes()).toHaveLength(0);
    fireEvent.click(remove);
    const confirm = screen.getByText('确认删除规则');
    expect(confirm).toHaveClass('button-danger');
    fireEvent.click(confirm);
    await waitFor(() => expect(deletes().map(([url]) => url)).toEqual(['/api/execution-rules/rule?expected_revision=7']));
  });
