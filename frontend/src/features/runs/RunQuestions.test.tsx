import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RunQuestions } from './RunQuestions';
import type { Run } from '../../shared/types/types';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const run = { id: 'r', root_id: 'r', status: 'waiting_input', question_count: 1 } as Run;
const question = { id: 'q', revision: 3, status: 'pending', answer: null,
  request: { question: '面向哪些读者？', options: ['初学者', '有经验'], context: '决定解释深度' } };

it('loads saved questions and submits the selected answer with its revision', async () => {
  const posts: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({});
    }
    return Response.json([question]);
  }));
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: '初学者' }));
  expect(posts).toHaveLength(0);
  await userEvent.click(screen.getByRole('button', { name: '提交回答' }));
  expect(posts).toEqual([{ path: '/api/runs/r/questions/q/answer', body: { expected_revision: 3, kind: 'option', value: '初学者' } }]);
});

it('keeps paused answers distinct from continuation and supports free text', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json([question]);
  }));
  render(<RunQuestions run={{ ...run, status: 'paused' }} refreshKey={1} onChanged={() => {}} />);
  await userEvent.type(await screen.findByRole('textbox', { name: '你的回答' }), '结合代码讲解');
  expect(screen.getByText('回答会保存，任务保持暂停，仍需明确继续。')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '提交回答' }));
  expect(posts).toEqual([{ expected_revision: 3, kind: 'text', value: '结合代码讲解' }]);
});

it('reloads answered questions without enabling resubmission', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([{ ...question, status: 'answered', answer: { kind: 'text', value: '先讲概念' } }])));
  render(<RunQuestions run={{ ...run, status: 'completed' }} refreshKey={1} onChanged={() => {}} />);
  expect(await screen.findByText('你的回答：先讲概念')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '提交回答' })).not.toBeInTheDocument();
});

it('submits typed MCP fields while the main run waits for its child', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json([{ ...question, kind: 'mcp', request: { question: '服务需要信息', requests: [{
      id: 'quantity', mode: 'form', message: '选择核对范围', requested_schema: {
        type: 'object', properties: {
          count: { type: 'integer', title: '条数', minimum: 1, maximum: 5 },
          detailed: { type: 'boolean', title: '详细说明' },
          depth: { type: 'string', title: '深度', enum: ['基础', '进阶'] },
        }, required: ['count', 'detailed', 'depth'],
      },
    }] } }]);
  }));
  render(<RunQuestions run={{ ...run, status: 'waiting_children' }} refreshKey={1} onChanged={() => {}} />);
  await userEvent.type(await screen.findByRole('spinbutton', { name: '条数（必填）' }), '3');
  await userEvent.click(screen.getByRole('combobox', { name: '详细说明（必填）' }));
  await userEvent.click(screen.getByRole('option', { name: '否' }));
  await userEvent.click(screen.getByRole('combobox', { name: '深度（必填）' }));
  await userEvent.click(screen.getByRole('option', { name: '基础' }));
  await userEvent.click(screen.getByRole('button', { name: '提交并继续' }));
  expect(posts).toEqual([{ expected_revision: 3, kind: 'mcp', value: {
    quantity: { action: 'accept', content: { count: 3, detailed: false, depth: '基础' } },
  } }]);
});

it('URL continuation asks for acknowledgment without collecting credentials', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json([{ ...question, kind: 'mcp', request: { question: '服务需要确认', requests: [{
      id: 'verify', mode: 'url', message: '请核对服务状态', url: 'https://example.com/verify',
    }] } }]);
  }));
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  expect(await screen.findByRole('link', { name: '打开服务页面完成操作 ↗' })).toHaveAttribute('href', 'https://example.com/verify');
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '提交并继续' }));
  expect(posts).toHaveLength(0);
  await userEvent.click(screen.getByRole('checkbox', { name: '我已在服务页面操作，继续核对' }));
  await userEvent.click(screen.getByRole('button', { name: '提交并继续' }));
  expect(posts).toEqual([{ expected_revision: 3, kind: 'mcp', value: { verify: { action: 'accept' } } }]);
});

it('numbers options, clears the selection on free input, and submits a decline with the revision', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return Response.json({}); }
    return Response.json([{ ...question, request: { ...question.request, options: ['初学者', '有经验', '两者都包括'] } }]);
  }));
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  const first = await screen.findByRole('button', { name: '初学者' });
  expect(first).toHaveTextContent(/^1/);
  expect(screen.getByRole('button', { name: '有经验' })).toHaveTextContent(/^2/);
  expect(screen.getByRole('button', { name: '两者都包括' })).toHaveTextContent(/^3/);
  await userEvent.click(first);
  const input = screen.getByRole('textbox', { name: '你的回答' });
  expect(input).toHaveValue('');
  await userEvent.type(input, '按章节区分');
  expect(first).toHaveAttribute('aria-pressed', 'false');
  await userEvent.click(screen.getByRole('button', { name: '暂不回答' }));
  expect(posts).toEqual([{ expected_revision: 3, kind: 'decline', value: '' }]);
});

it('disables submit when free text is cleared after replacing an option', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([question])));
  const user = userEvent.setup();
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  const option = await screen.findByRole('button', { name: '初学者' });
  await user.click(option);
  const input = screen.getByRole('textbox', { name: '你的回答' });
  await user.type(input, '自定义');
  await user.clear(input);
  expect(option).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: '提交回答' })).toBeDisabled();
});

it('submits free text after replacing a selected option', async () => {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({});
    }
    return Response.json([question]);
  }));
  const user = userEvent.setup();
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  await user.click(await screen.findByRole('button', { name: '初学者' }));
  await user.type(screen.getByRole('textbox', { name: '你的回答' }), '按章节分层');
  await user.click(screen.getByRole('button', { name: '提交回答' }));
  expect(posts).toEqual([{ expected_revision: 3, kind: 'text', value: '按章节分层' }]);
});

it('retains a conflict across a revision refresh, resets the draft and clears the error on retry', async () => {
  let current = question;
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json([current]);
    posts.push(JSON.parse(String(init.body)));
    if (posts.length === 1) {
      current = { ...question, revision: 4, request: {
        ...question.request, question: '还需要补充什么？', options: [],
      } };
      return Response.json({ detail: '问题修订已变化，请重新回答' }, { status: 409 });
    }
    return Response.json({});
  }));
  const user = userEvent.setup();
  render(<RunQuestions run={run} refreshKey={1} onChanged={() => {}} />);
  await user.type(await screen.findByRole('textbox', { name: '你的回答' }), '旧答案');
  await user.click(screen.getByRole('button', { name: '提交回答' }));
  await screen.findByRole('heading', { name: '还需要补充什么？' });
  expect(screen.getByRole('alert')).toHaveTextContent('问题修订已变化，请重新回答');
  const input = screen.getByRole('textbox', { name: '你的回答' });
  expect(input).toHaveValue('');
  expect(input).toHaveAttribute('placeholder', '输入你的回答或补充说明…');
  const submit = screen.getByRole('button', { name: '提交回答' });
  expect(submit).toBeDisabled();
  await user.type(input, '新答案');
  await user.click(submit);
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(posts).toEqual([
    { expected_revision: 3, kind: 'text', value: '旧答案' },
    { expected_revision: 4, kind: 'text', value: '新答案' },
  ]);
});
