import { cleanup, render, screen, waitFor } from '@testing-library/react';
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
