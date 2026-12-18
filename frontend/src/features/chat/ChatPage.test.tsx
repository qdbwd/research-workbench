// 请求失败后的重试和用户明确再次发送是不同动作，不能共享永久幂等键。
import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { EmbeddedResearchMap } from '../research/ResearchMapPage';
import { ResearchBrief, sampleBrief } from '../research/ResearchBrief';
import { ChatPage } from './ChatPage';
import { testSnapshot, testTurn } from './thread/testSnapshot';
import { WorkspaceContext } from '../../shared/state/workspace';
import { LearningPage } from '../learning/LearningPage';

let namespace: string;
beforeEach(() => { namespace = crypto.randomUUID(); });
function configureFetch(handler: (url: string, options?: RequestInit) => Promise<Response>) {
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/client-state') return Response.json({ namespace, contract_version: 1 });
    const response = await handler(url, options);
    const match = url.match(/^\/api\/conversations\/([^/]+)\/snapshot(?:\?|$)/);
    if (match && response.ok && Array.isArray(await response.clone().json())) return Response.json(testSnapshot(match[1]));
    return response;
  });
}
async function sendMessage(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: '发送' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it('reloads knowledge collections when the workspace version changes', async () => {
  let name = '原向量知识库';
  configureFetch(async (url) => {
    if (url === '/api/retrieval/collections') return Response.json([{ id: 'group', name,
      asset_count: 1, chunks_embedded: 1, chunks_total: 1 }]);
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const view = (version: number) => (
    <MemoryRouter><WorkspaceContext.Provider value={{ version, refresh: () => {} }}>
      <ChatPage />
    </WorkspaceContext.Provider></MemoryRouter>
  );
  const { rerender } = render(view(0));
  const mount = screen.getByRole('button', { name: '挂载知识库' });
  await waitFor(() => expect(mount).toBeEnabled());
  await userEvent.click(mount);
  await userEvent.click(screen.getByRole('button', { name: /按向量知识库多选…/ }));
  await screen.findByText('原向量知识库');

  name = '更新后的向量知识库';
  rerender(view(1));
  expect(await screen.findByText('更新后的向量知识库')).toBeVisible();
  expect(screen.queryByText('原向量知识库')).not.toBeInTheDocument();
});

it('hydrates the previous run settings, keeping stale collections and browser mode out of submission', async () => {
  const submissions: Record<string, unknown>[] = [];
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('old-chat', {
      last_run_preferences: {
        rag_scope: 'auto', collection_ids: [], stale_collection_ids: ['deleted-collection'],
        knowledge_mode: true, publication_mode: 'direct', knowledge_only: true, delegation: false, browser_mode: 'launch',
      },
    }));
    if (url.endsWith('/messages') && options?.method === 'POST') {
      submissions.push(JSON.parse(String(options.body)));
      return Response.json({ id: 'run' }, { status: 202 });
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/chat/old-chat']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const input = await screen.findByRole('textbox', { name: '发送给研发助手的消息' });
  const box = within(input.closest('form')!);
  expect(await box.findByText('向量知识库已失效，已降级为按需检索')).toBeVisible();
  expect(box.getByText('仅使用知识库', { exact: true })).toBeVisible();
  expect(box.getByText('已关子Agent分工')).toBeVisible();
  expect(box.queryByText(/网页取证：/)).not.toBeInTheDocument();
  await user.type(input, '继续核对原文');
  await sendMessage(user);
  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({ publication_mode: 'direct', knowledge_mode: true, knowledge_only: true, delegation: false });
  expect(submissions[0]).not.toHaveProperty('browser_mode');
  expect(submissions[0]).not.toHaveProperty('collection_ids');
});

it('submits on Enter while keeping Shift+Enter for newline', async () => {
  const posts: string[] = [];
  configureFetch(async (url, options) => {
    if (options?.method === 'POST') {
      posts.push(url);
      return Response.json({ id: url === '/api/conversations' ? 'enter-chat' : 'enter-run' });
    }
    if (url.endsWith('/runtime-settings')) return Response.json({ permission_mode: 'ask', reasoning_effort: 'default', revision: 0 });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter><Routes>
    <Route path="/" element={<ChatPage />} />
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '第一行{Shift>}{Enter}{/Shift}第二行');
  expect(input).toHaveValue('第一行\n第二行');
  expect(posts).toHaveLength(0);
  await user.type(input, '{Enter}');
  await waitFor(() => expect(posts).toEqual(['/api/conversations', '/api/conversations/enter-chat/messages']));
  await waitFor(() => expect(input).toHaveValue(''));
});

it('loads one conversation snapshot without fetching old run or message feeds', async () => {
  const bodies: Record<string, unknown>[] = [];
  const feedUrls: string[] = [];
  configureFetch(async (url, options) => {
    if (options?.method === 'POST') {
      bodies.push(JSON.parse(String(options.body)));
      return Response.json({ id: 'next-run' });
    }
    if (url === '/api/retrieval/collections') {
      return Response.json([{ id: 'col-pay', name: '支付专题', asset_count: 3, chunks_embedded: 6, chunks_total: 6 }]);
    }
    if (url.includes('/snapshot') || url.includes('/messages/page') || url.includes('/runs/page') || url.includes('/runtime-settings')) feedUrls.push(url);
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('chat-1', { turns: [
      testTurn({ id: 'main-1', task: '主问答', tool_calls: 8 }),
    ] }));
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<StrictMode><MemoryRouter initialEntries={['/chat/chat-1']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter></StrictMode>);
  expect(await screen.findByRole('link', { name: '任务详情' })).toBeVisible();
  expect(screen.queryByText(/8 步工具/)).not.toBeInTheDocument();
  expect(screen.queryByText('evolution_review')).not.toBeInTheDocument();
  expect(feedUrls).toEqual(['/api/conversations/chat-1/snapshot']);

  const mount = screen.getByRole('button', { name: '挂载知识库' });
  await waitFor(() => expect(mount).toBeEnabled());
  await user.click(mount);
  await user.click(screen.getByRole('button', { name: /按向量知识库多选…/ }));
  await user.click(await screen.findByLabelText(/支付专题/));
  let restoreFocus: FrameRequestCallback | undefined;
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementationOnce((callback) => {
    restoreFocus = callback;
    return 1;
  });
  try {
    await user.click(screen.getByRole('button', { name: '应用所选向量知识库' }));
  } finally {
    frame.mockRestore();
  }

  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await user.click(input);
  expect(restoreFocus).toBeDefined();
  act(() => restoreFocus?.(performance.now()));
  expect(input).toHaveFocus();
  await user.type(input, '第一轮提问');
  await sendMessage(user);
  await waitFor(() => expect(bodies).toHaveLength(1));
  expect(bodies[0]).toMatchObject({ rag_scope: 'collections', collection_ids: ['col-pay'] });
  await waitFor(() => expect(input).toHaveValue(''));

  await user.type(input, '第二轮追问');
  await sendMessage(user);
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[1]).toMatchObject({ rag_scope: 'collections', collection_ids: ['col-pay'] });
});

it('keeps the draft while switching, creating and clearing projects and submits the selected project', async () => {
  const mutations: { url: string; body: Record<string, unknown> }[] = [];
  const alpha = { id: '00000000-0000-4000-8000-000000000001', name: '项目甲', pinned: false };
  const beta = { id: '00000000-0000-4000-8000-000000000002', name: '项目乙', pinned: false };
  const created = { id: '00000000-0000-4000-8000-000000000003', name: '新项目', pinned: false };
  configureFetch(async (url, options) => {
    if (options?.method === 'POST') {
      mutations.push({ url, body: JSON.parse(String(options.body)) });
      if (url === '/api/conversation-projects') return Response.json(created);
      return Response.json({ id: url === '/api/conversations' ? 'project-conversation' : 'project-run' });
    }
    if (url === '/api/conversation-projects') return Response.json({ items: [alpha, beta] });
    if (url.endsWith('/runtime-settings')) return Response.json({ permission_mode: 'ask', reasoning_effort: 'default', revision: 0 });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[`/?draft=new&project=${alpha.id}`]}><Routes>
    <Route path="/" element={<ChatPage />} />
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const picker = await screen.findByRole('button', { name: '项目归属 · 项目甲' });
  await waitFor(() => expect(picker).toBeEnabled());
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await user.type(input, '保留这份草稿');
  await user.click(picker);
  await user.click(screen.getByRole('button', { name: '项目乙' }));
  await user.click(await screen.findByRole('button', { name: '项目归属 · 项目乙' }));
  await user.click(screen.getByRole('button', { name: '不关联项目' }));
  await user.click(await screen.findByRole('button', { name: '项目归属 · 不关联项目' }));
  expect(mutations).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  await user.type(screen.getByRole('textbox', { name: '项目名称' }), created.name);
  await user.click(screen.getByRole('button', { name: '创建项目' }));
  await screen.findByRole('button', { name: '项目归属 · 新项目' });
  expect(input).toHaveValue('保留这份草稿');
  await sendMessage(user);
  await waitFor(() => expect(mutations).toEqual([
    { url: '/api/conversation-projects', body: expect.objectContaining({ name: created.name }) },
    { url: '/api/conversations', body: expect.objectContaining({ project_id: created.id }) },
    { url: '/api/conversations/project-conversation/messages', body: expect.objectContaining({ content: '保留这份草稿' }) },
  ]));
});

it('hides the composer project picker on existing conversations while keeping the composer draft', async () => {
  const first = { id: 'project-1', name: '原项目', pinned: false };
  const conversation = { id: 'conversation', title: '会话', project_id: first.id, project_revision: 7 };
  configureFetch(async (url) => {
    if (url === '/api/conversation-projects') return Response.json({ items: [first] });
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot(conversation.id, { conversation }));
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/chat/conversation']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const input = await screen.findByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '不丢失的会话草稿');
  expect(screen.queryByRole('button', { name: /项目归属/ })).not.toBeInTheDocument();
  expect(input).toHaveValue('不丢失的会话草稿');
});

it('opens an archived conversation read-only and restores the composer', async () => {
  const archived = { id: 'archived', title: '旧会话', archived_at: '2026-11-29T01:00:00Z' };
  const restores: unknown[] = [];
  let resolveSummary!: (response: Response) => void;
  const summary = new Promise<Response>((resolve) => { resolveSummary = resolve; });
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return summary;
    if (url === '/api/conversations/archived' && options?.method === 'PATCH') {
      restores.push(JSON.parse(String(options.body)));
      return Response.json({ ...archived, archived_at: null });
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/chat/archived']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  expect(screen.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '更多设置与材料' })).not.toBeInTheDocument();
  await act(async () => { resolveSummary(Response.json(testSnapshot(archived.id, { conversation: archived }))); });
  expect(await screen.findByText('该会话已归档，当前仅支持只读浏览')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: '发送给研发助手的消息' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '永久删除' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '恢复会话' }));
  expect(await screen.findByRole('textbox', { name: '发送给研发助手的消息' })).toBeVisible();
  expect(restores).toEqual([{ archived: false }]);
});

it('retries an assistant-message fork with the same key and opens the new conversation', async () => {
  const requests: Record<string, unknown>[] = [];
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('original', {
      conversation: { id: 'original', title: '旧会话', archived_at: '2026-11-29T01:00:00Z' },
      turns: [testTurn({ id: 'original-run', items: [
        { id: 'item-reply', kind: 'assistant_text', message_id: 'reply-1', content: '分支起点' },
      ] })],
    }));
    if (url === '/api/conversations/original/fork' && options?.method === 'POST') {
      requests.push(JSON.parse(String(options.body)));
      if (requests.length === 1) throw new Error('连接已断开');
      return Response.json({ id: 'forked' }, { status: 201 });
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/chat/original']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
    <Route path="/chat/forked" element={<p>新分支会话</p>} />
  </Routes></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: '分支到新聊天' }));
  await screen.findByText('连接已断开');
  await user.click(screen.getByRole('button', { name: '分支到新聊天' }));
  expect(await screen.findByText('新分支会话')).toBeVisible();
  expect(requests).toEqual([
    { up_to_message_id: 'reply-1', request_key: expect.any(String) },
    { ...requests[0] },
  ]);
});

it('opens a fixed object link alongside chat and returns focus without losing the draft', async () => {
  configureFetch(async (url) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('conversation', { turns: [
      testTurn({ id: 'citing-run', items: [
        { id: 'item-answer', kind: 'assistant_text', message_id: 'answer', content: '请核对[当时的说明](/knowledge/procedure?version=version-old)。' },
      ] }),
    ] }));
    if (url === '/api/knowledge/procedure?version_id=version-old') return Response.json({
      id: 'procedure', document_id: 'procedure', version_id: 'version-old', version: 2,
      title: '历史规程', body: '〔历史规程〕先需要审批，然后登记。', summary: '', category: '', tags: [], archived: false,
    });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
        <Route path="/knowledge/:id" element={<p>已离开会话</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '我还没写完');
  const citation = await screen.findByRole('link', { name: '当时的说明' });
  await user.click(citation);
  expect(await screen.findByText('〔历史规程〕先需要审批，然后登记。')).toBeVisible();
  expect(screen.queryByText('已离开会话')).not.toBeInTheDocument();
  expect(input).toHaveValue('我还没写完');
  await user.click(screen.getByRole('button', { name: '关闭 当时的说明' }));
  expect(screen.queryByRole('region', { name: '资料查看器' })).not.toBeInTheDocument();
  await waitFor(() => expect(citation).toHaveFocus());
  expect(input).toHaveValue('我还没写完');
});

it('reviews the research brief and map in a closable tab without leaving the conversation', async () => {
  const task = {
    id: 'pilot', title: '内部问答试点', status: 'open', home_conversation_id: 'conversation', control_version: 1,
    main_branch_id: 'main-branch', head: { id: 'initial', number: 1, state: {
      phase: 'investigation', brief: { goal: '核对问答失败的原因', key_decisions: '复现错误引用', next_action: '比较候选片段' },
    } },
  };
  configureFetch(async (url) => {
    if (url.endsWith('/research-task') || url === '/api/research-tasks/pilot') return Response.json(task);
    if (url.split('?')[0].endsWith('/map')) return Response.json({ revision_id: 'initial', number: 1, nodes: [] });
    if (url.includes('/revisions')) return Response.json({ items: [], next_before: null });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/chat/conversation']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '先验证旧版误引。');
  await user.click(await screen.findByRole('button', { name: /在右侧查看研发任务/ }));
  expect(screen.getByRole('tab', { name: /研发工作台/ })).toHaveAttribute('aria-selected', 'true');
  const brief = render(<MemoryRouter><ResearchBrief brief={{...sampleBrief,...task.head.state.brief}} /></MemoryRouter>);
  expect(screen.getByText('核对问答失败的原因')).toBeVisible();
  expect(screen.getByRole('link', { name: '全屏打开' })).toHaveAttribute('href', '/research/pilot?tab=brief&branch=main-branch');
  expect(screen.queryByRole('link', { name: /独立实验|分支与提交|研发成果/ })).not.toBeInTheDocument();
  brief.unmount();
  await user.click(screen.getByRole('button', { name: '目录' }));
  await user.click(screen.getByRole('button', { name: '研究地图' }));
  const map = render(<MemoryRouter><EmbeddedResearchMap taskId="pilot" branchId="main-branch" /></MemoryRouter>);
  expect(await screen.findByText('研究地图还没有主题。')).toBeVisible();
  map.unmount();
  await user.click(screen.getByRole('button', { name: /关闭 研发工作台/ }));
  expect(input).toBeVisible();
  expect(input).toHaveValue('先验证旧版误引。');
});

it('starts knowledge organization from the composer without sending or taking publication permission', async () => {
  const submissions: { content: string; publication_mode: string; knowledge_only: boolean }[] = [];
  configureFetch(
    vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        submissions.push(JSON.parse(String(options.body)));
        return Response.json({ id: 'run-organize' }, { status: 202 });
      }
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes><Route path="/chat/:conversationId" element={<ChatPage />} /></Routes>
    </MemoryRouter>,
  );
  const input = screen.getByRole('textbox', { name: /发送给.*的消息/ });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '只整理检查点的恢复条件。');
  await user.click(screen.getByRole('button', { name: '更多设置与材料' }));
  await user.click(screen.getByRole('menuitem', { name: '知识与学习' }));
  expect(input).toHaveValue('只整理检查点的恢复条件。');
  expect(input).toHaveFocus();
  expect(submissions).toHaveLength(0);
  await sendMessage(user);
  await waitFor(() => expect(submissions).toEqual([expect.objectContaining({
    content: '只整理检查点的恢复条件。',
    publication_mode: 'ask',
    knowledge_only: false,
    knowledge_mode: true,
  })]));
});

it.each([true, false])('binds learning-task creation to the current conversation even if it is absent from recent chats (listed: %s)', async (listed) => {
  const requests: string[] = [];
  configureFetch(async (url, options) => {
    if (options?.method === 'POST') {
      requests.push(url);
      const body = JSON.parse(String(options.body));
      expect(body.conversation_id).toBe('conversation');
      return Response.json({ id: 'new-learning-task' }, { status: 201 });
    }
    if (url === '/api/conversations') {
      return Response.json(listed ? [{ id: 'conversation', title: '当前研究会话' }] : []);
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
        <Route path="/learning" element={<LearningPage />} />
        <Route path="/learning/new-learning-task" element={<p>已创建学习任务</p>} />
      </Routes>
    </MemoryRouter>,
  );
  expect(screen.queryByRole('heading', { name: '对话' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '删除会话' })).not.toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: '更多设置与材料' }));
  await user.click(await screen.findByRole('menuitem', { name: '知识与学习' }));
  await user.click(await screen.findByRole('link', { name: '学习页' }));
  await waitFor(() => expect(screen.getByRole('combobox', { name: '会话' }))
    .toHaveTextContent(listed ? '当前研究会话' : '当前会话'));
  expect(requests).toEqual([]);
  await user.type(screen.getByRole('textbox', { name: '任务标题' }), '理解检查点');
  await user.type(screen.getByRole('textbox', { name: '想了解什么、用于什么' }), '核对恢复规则');
  expect(screen.getByRole('button', { name: '建立任务' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '建立任务' }));
  expect(await screen.findByText('已创建学习任务')).toBeInTheDocument();
  expect(requests).toEqual(['/api/learning-tasks']);
});

it('shows only provider-declared reasoning levels and submits the selected value', async () => {
  const submissions: { reasoning_effort: string }[] = [];
  let settings = { permission_mode: 'ask', reasoning_effort: 'default', revision: 0 };
  configureFetch(
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/runtime-settings')) {
        if (options?.method === 'PATCH')
          settings = {
            ...settings,
            ...JSON.parse(String(options.body)),
            revision: settings.revision + 1,
          };
        return Response.json(settings);
      }
      if (url === '/api/model-capabilities')
        return Response.json({
          levels: ['low', 'high', 'max'],
          default_level: 'high',
          can_disable: true,
        });
      if (options?.method === 'POST') {
        submissions.push(JSON.parse(String(options.body)));
        return Response.json({ id: 'reasoning-run' }, { status: 202 });
      }
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const effortTrigger = await screen.findByRole('button', { name: '模型与思考强度' });
  await waitFor(() => expect(effortTrigger).toBeEnabled());
  await user.click(effortTrigger);
  expect(screen.queryByRole('radio', { name: '思考强度：中' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('radio', { name: '思考强度：最高' }));
  await waitFor(() => expect(effortTrigger).toHaveTextContent('最高'));
  await waitFor(() => expect(screen.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeEnabled());
  await user.type(screen.getByRole('textbox', { name: '发送给研发助手的消息' }), '分析材料');
  await sendMessage(user);
  await waitFor(() => expect(submissions[0].reasoning_effort).toBe('max'));
});

it('shows model-input context percentage and reports when cache measurements are absent', async () => {
  configureFetch(
    vi.fn(async (url: string) => {
      if (url.endsWith('/context-usage'))
        return Response.json({
          input_tokens: 131072,
          model_window: 1048576,
          percentage: 50,
          method: 'provider_usage',
          estimated: false,
          basis: 'last_model_input',
          output_reserve: 8192,
          framing_reserve: 4096,
          summary_trigger_tokens: 235929,
          summary_fraction: 0.9,
          summary_trigger_basis: 'input_tokens',
          working_window: 262144,
        });
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('上下文 50%')).toBeInTheDocument();
  expect(screen.getByText('50%')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '上下文 50%' }));
  expect(screen.getByText('131.1k / 262.1k')).toBeInTheDocument();
  expect(screen.getByText('模型未返回缓存复用用量。')).toBeVisible();
  expect(screen.getByText(/达到 90.0%/)).toBeVisible();
});

it('reuses an uncertain request key but creates a fresh key after confirmed success', async () => {
  const submissions: { content: string; request_key: string }[] = [];
  configureFetch(
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes('/submission-receipt?')) return Response.json({ state: 'not_accepted' });
      if (options?.method === 'POST') {
        submissions.push(JSON.parse(String(options.body)));
        if (submissions.length === 1) throw new TypeError('连接中断，提交结果未知');
        return Response.json({ id: `run-${submissions.length}` }, { status: 202 });
      }
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const input = screen.getByRole('textbox', { name: '发送给研发助手的消息' });
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, '继续');
  await sendMessage(user);
  expect(await screen.findByText('网络波动，正在自动重连…')).toBeInTheDocument();
  expect(input).toHaveValue('继续');
  await user.click(await screen.findByRole('button', { name: '重试' }));
  await waitFor(() => expect(input).toHaveValue(''));
  await user.type(input, '继续');
  await sendMessage(user);
  await waitFor(() => expect(submissions).toHaveLength(3));
  expect(submissions[0].request_key).toBe(submissions[1].request_key);
  expect(submissions[2].request_key).not.toBe(submissions[1].request_key);
});

it('keeps the original request frozen while changed options remain in the next draft', async () => {
  const submissions: { knowledge_only: boolean; request_key: string }[] = [];
  configureFetch(
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.includes('/submission-receipt?')) return Response.json({ state: 'not_accepted' });
      if (options?.method === 'POST') {
        submissions.push(JSON.parse(String(options.body)));
        if (submissions.length === 1) throw new TypeError('连接中断，提交结果未知');
        return Response.json({ id: 'run-knowledge-only' }, { status: 202 });
      }
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: '更多设置与材料' }));
  await user.click(screen.getByRole('menuitem', { name: '本次任务设置' }));
  expect(screen.queryByRole('checkbox', { name: '允许辅助模型' })).not.toBeInTheDocument();
  let option = screen.getByRole('checkbox', { name: '仅使用知识库' });
  expect(option).not.toBeChecked();
  await user.click(screen.getByRole('button', { name: '完成' }));
  await waitFor(() => expect(screen.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeEnabled());
  await user.type(screen.getByRole('textbox', { name: '发送给研发助手的消息' }), '核对材料');
  await sendMessage(user);
  expect(await screen.findByText('网络波动，正在自动重连…')).toBeInTheDocument();
  expect(submissions[0].knowledge_only).toBe(false);
  await user.click(screen.getByRole('button', { name: '更多设置与材料' }));
  await user.click(screen.getByRole('menuitem', { name: '本次任务设置' }));
  option = screen.getByRole('checkbox', { name: '仅使用知识库' });
  await user.click(option);
  await user.click(screen.getByRole('button', { name: '完成' }));
  await user.click(await screen.findByRole('button', { name: '重试' }));
  await waitFor(() => expect(submissions).toHaveLength(2));
  expect(submissions[1].knowledge_only).toBe(false);
  expect(submissions[1].request_key).toBe(submissions[0].request_key);
  await sendMessage(user);
  await waitFor(() => expect(submissions).toHaveLength(3));
  expect(submissions[2].knowledge_only).toBe(true);
  expect(submissions[2].request_key).not.toBe(submissions[0].request_key);
});

it('lets the user turn subagent delegation off without forcing it back on', async () => {
  const submissions: { delegation: boolean }[] = [];
  configureFetch(
    vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        submissions.push(JSON.parse(String(options.body)));
        return Response.json({ id: 'run-no-delegation' }, { status: 202 });
      }
      return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: '更多设置与材料' }));
  await user.click(screen.getByRole('menuitem', { name: '本次任务设置' }));
  const option = screen.getByRole('checkbox', { name: '允许子Agent分工' });
  if ((option as HTMLInputElement).checked) await user.click(option);
  await user.click(screen.getByRole('button', { name: '完成' }));
  await waitFor(() => expect(screen.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeEnabled());
  await user.type(screen.getByRole('textbox', { name: '发送给研发助手的消息' }), '自行核对');
  await sendMessage(user);
  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0].delegation).toBe(false);
  await user.click(screen.getByRole('button', { name: '更多设置与材料' }));
  await user.click(screen.getByRole('menuitem', { name: '本次任务设置' }));
  expect(screen.getByRole('checkbox', { name: '允许子Agent分工' })).not.toBeChecked();
});

it('drops collections deleted during an open chat and leaves a dismissible explanation', async () => {
  let collections = [{ id: 'col-gone', name: '临时向量知识库', asset_count: 1, chunks_embedded: 1, chunks_total: 1 }];
  configureFetch(async (url) => {
    if (url === '/api/retrieval/collections') return Response.json(collections);
    if (url.endsWith('/runtime-settings')) {
      return Response.json({ permission_mode: 'ask', reasoning_effort: 'default', revision: 0 });
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  const view = (version: number) => (
    <MemoryRouter initialEntries={['/chat/chat-stale']}>
      <WorkspaceContext.Provider value={{ version, refresh: () => {} }}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
  const { rerender } = render(view(0));
  const mount = await screen.findByRole('button', { name: '挂载知识库' });
  await waitFor(() => expect(mount).toBeEnabled());
  await user.click(mount);
  await user.click(screen.getByRole('button', { name: /按向量知识库多选…/ }));
  await user.click(await screen.findByText('临时向量知识库'));
  await user.click(screen.getByRole('button', { name: '应用所选向量知识库' }));
  expect(await screen.findByRole('button', { name: '移除挂载 临时向量知识库' })).toBeVisible();

  // 模拟后台删除该向量知识库后刷新工作区
  collections = [];
  rerender(view(1));
  const notice = '向量知识库已失效，已降级为按需检索';
  expect(await screen.findByText(notice)).toBeVisible();
  expect(screen.queryByRole('button', { name: '移除挂载 临时向量知识库' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '清除失效提示' }));
  await waitFor(() => expect(screen.queryByText(notice)).not.toBeInTheDocument());
});

it('updates an assistant item in place while preserving an expanded reasoning item', async () => {
  const reads: string[] = [];
  class TestStream extends EventTarget {
    static latest: TestStream;
    constructor(readonly url: string) { super(); TestStream.latest = this; }
    close() {}
    push(sequence: number, kind: string, data: unknown) {
      this.dispatchEvent(new MessageEvent('conversation', { data: JSON.stringify({ sequence, kind, run_id: 'run-proc-1', data }) }));
    }
  }
  vi.stubGlobal('EventSource', TestStream);
  configureFetch(async (url) => {
    reads.push(url);
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('chat-proc', {
      active_turn_id: 'run-proc-1', turns: [testTurn({ id: 'run-proc-1', status: 'running', items: [
        { id: 'thought', kind: 'reasoning', status: 'running', content: '核对渠道 B 的连接池。' },
        { id: 'reply', kind: 'assistant_text', content: '渠道 B' },
      ] })],
    }));
    return Response.json([]);
  });
  render(<MemoryRouter initialEntries={['/chat/chat-proc']}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  const toggle = await screen.findByRole('button', { name: /已思考|思考中/ });
  await userEvent.click(toggle);
  const original = screen.getByText('渠道 B').closest('article');
  expect(TestStream.latest.url).toBe('/api/conversations/chat-proc/events?after=1');
  await act(async () => {
    TestStream.latest.push(2, 'item_completed', { item: { id: 'thought', kind: 'reasoning', status: 'completed' } });
    TestStream.latest.push(3, 'item_completed', { item: { id: 'reply', kind: 'assistant_text', content: '渠道 B 的连接池已满。', message_id: 'reply-message' } });
    TestStream.latest.push(4, 'turn_finished', { turn: { id: 'run-proc-1', status: 'completed' } });
  });
  expect(screen.getByText('渠道 B 的连接池已满。').closest('article')).toBe(original);
  expect(screen.getByRole('button', { name: /已思考/ })).toBe(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('核对渠道 B 的连接池。')).toBeVisible();
  expect(reads.filter((url) => /\/messages\/page|\/runs\/page|\/process|\/tools\//.test(url))).toEqual([]);
});

it('auto-clears unread state once upon opening an active conversation and shows arrowless task detail link', async () => {
  const patches: Record<string, unknown>[] = [];
  const conv = { id: 'unread-chat', title: '未读会话', manual_unread: true, archived_at: null };
  const finishedRun = testTurn({
    id: 'run-done-1', conversation_id: 'unread-chat', status: 'completed', created_at: '2026-11-29T10:00:00Z',
    items: [{ id: 'item-done', message_id: 'reply', kind: 'assistant_text', content: '已核对查询结果' }],
  });
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot(conv.id, { conversation: conv, turns: [finishedRun] }));
    if (url === '/api/conversations/unread-chat' && options?.method === 'PATCH') {
      const body = JSON.parse(String(options.body));
      patches.push(body);
      return Response.json({ ...conv, ...body });
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });

  render(
    <MemoryRouter initialEntries={['/chat/unread-chat']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() => expect(patches).toEqual([{ manual_unread: false }]));
  const detailLink = await screen.findByRole('link', { name: '任务详情' });
  expect(detailLink).toHaveAttribute('href', '/runs/run-done-1');
  expect(screen.queryByRole('link', { name: '任务详情 →' })).not.toBeInTheDocument();
  const footer = within(screen.getByLabelText('回复操作'));
  expect(footer.getByRole('button', { name: '复制回复' })).toBeVisible();
  expect(footer.getByRole('button', { name: '分支到新聊天' })).toBeVisible();
  expect(footer.getByRole('link', { name: '任务详情' })).toBe(detailLink);
  await waitFor(() => expect(footer.getByText(/^(?:\d{4}年)?\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/)).toHaveAttribute('datetime', finishedRun.finished_at));
  expect(screen.queryByText('已结束', { exact: true })).not.toBeInTheDocument();
});

it('waits for ApplicationActivity snapshot before locking auto-read', async () => {
  const { ApplicationActivity } = await import('../activity/ApplicationActivity');
  const patches: string[] = [];
  let resolveActivity!: (value: Response) => void;
  const activityResponse = new Promise<Response>((resolve) => { resolveActivity = resolve; });
  const conv = { id: 'run-unread-chat', title: '运行未读会话', manual_unread: false, archived_at: null };
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot(conv.id, { conversation: conv }));
    if (url.startsWith('/api/activity?conversation_ids=')) {
      if (url.includes('run-unread-chat')) return activityResponse;
      return Response.json({ revision: 1, counts: { all: 0, attention: 0, active: 0, unread: 0 }, conversations: {}, management: { attention: 0, items: [], truncated: false }, checked_at: '2026-11-29T10:00:00Z' });
    }
    if (url === '/api/conversations/run-unread-chat' && options?.method === 'PATCH') {
      patches.push(String(options.body));
      return Response.json(conv);
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });

  render(
    <ApplicationActivity version={1}>
      <MemoryRouter initialEntries={['/chat/run-unread-chat']}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </ApplicationActivity>,
  );

  // /api/conversations 先于 /api/activity 返回时，不应提前落锁漏清 Run 未读。
  await screen.findByRole('textbox', { name: '发送给研发助手的消息' });
  expect(patches).toEqual([]);

  resolveActivity(Response.json({
    revision: 2,
    counts: { all: 1, attention: 0, active: 0, unread: 1 },
    conversations: { 'run-unread-chat': { attention: false, active: false, unread: true } },
    management: { attention: 0, items: [], truncated: false },
    checked_at: '2026-11-29T10:00:01Z',
  }));
  await waitFor(() => expect(patches).toEqual([JSON.stringify({ manual_unread: false })]));
});

it('skips auto-clearing unread state when opening an archived conversation', async () => {
  const { ApplicationActivity } = await import('../activity/ApplicationActivity');
  const patches: string[] = [];
  const archivedConv = {
    id: 'archived-chat',
    title: '已归档会话',
    manual_unread: true,
    archived_at: '2026-11-29T01:00:00Z',
  };
  let activityFetched = false;
  configureFetch(async (url, options) => {
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot(archivedConv.id, { conversation: archivedConv }));
    if (url.startsWith('/api/activity?conversation_ids=')) {
      if (url.includes('archived-chat')) activityFetched = true;
      return Response.json({
        revision: 3,
        counts: { all: 0, attention: 0, active: 0, unread: 0 },
        conversations: { 'archived-chat': { attention: false, active: false, unread: true } },
        management: { attention: 0, items: [], truncated: false },
        checked_at: '2026-11-29T10:00:02Z',
      });
    }
    if (url === '/api/conversations/archived-chat' && options?.method === 'PATCH') {
      patches.push(String(options.body));
      return Response.json(archivedConv);
    }
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });

  render(
    <ApplicationActivity version={1}>
      <MemoryRouter initialEntries={['/chat/archived-chat']}>
        <Routes>
          <Route path="/chat/:conversationId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>
    </ApplicationActivity>,
  );

  await screen.findByText(/该会话已归档/);
  await waitFor(() => expect(activityFetched).toBe(true));
  expect(patches).toEqual([]);
});

it('clears stale researchMode and unblocks normal chat sending when a research task binds concurrently', async () => {
  class RaceStream extends EventTarget {
    static latest: RaceStream;
    constructor(readonly url: string) { super(); RaceStream.latest = this; }
    close() {}
    push(sequence: number, kind: string, data: unknown) {
      this.dispatchEvent(new MessageEvent('conversation', { data: JSON.stringify({ sequence, kind, data }) }));
    }
  }
  vi.stubGlobal('EventSource', RaceStream);
  let boundTask: Record<string, unknown> | null = null;
  const postedUrls: string[] = [];
  configureFetch(async (url, options) => {
    if (options?.method === 'POST') postedUrls.push(url);
    if (url === '/api/conversations/chat-race/snapshot') {
      return Response.json(testSnapshot('chat-race', { turns: [] }));
    }
    if (url === '/api/conversations/chat-race/research-task' && !options?.method) {
      return Response.json(boundTask);
    }
    if (url === '/api/conversations/chat-race/messages' && options?.method === 'POST') {
      return Response.json({ id: 'run-normal-1', status: 'queued' }, { status: 201 });
    }
    if (url === '/api/conversations/chat-race/runs') return Response.json([]);
    if (url.includes('/page')) return Response.json({ items: [], next_cursor: null });
    return Response.json([]);
  });

  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/chat/chat-race']}>
      <Routes>
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const plus = await screen.findByRole('button', { name: '更多设置与材料' });
  await user.click(plus);
  await user.click(await screen.findByRole('menuitem', { name: '研发模式' }));
  expect(await screen.findByRole('button', { name: '关闭研发模式' })).toBeVisible();

  const input = screen.getByRole('textbox');
  await user.type(input, '继续排查支付网关超时');

  // 模拟另一标签页同时将该会话绑定到研发任务并触发会话级研发状态事件
  boundTask = {
    id: 'rt-race-1',
    title: '并发绑定任务',
    status: 'open',
    control_version: 1,
    home_conversation_id: 'chat-race',
    main_branch_id: 'rb-1',
    write_branch_id: 'rb-1',
    branches: [{ id: 'rb-1', name: 'main', archived_at: null, head_revision_id: 'rr-2' }],
    head: { id: 'rr-2', number: 2, phase: 'exploration', state: { brief: { goal: '并发绑定任务' }, map: { nodes: [] }, material_refs: [] } },
  };
  await act(async () => {
    RaceStream.latest.push(2, 'research_state_changed', { task_id: 'rt-race-1' });
  });

  // 绑定后旧「研发模式」关闭胶囊消失，但输入框不锁死且可正常发送普通消息
  await waitFor(() => expect(screen.queryByRole('button', { name: '关闭研发模式' })).not.toBeInTheDocument());
  const sendButton = screen.getByRole('button', { name: '发送' });
  await waitFor(() => expect(sendButton).toBeEnabled());
  await user.click(sendButton);
  await waitFor(() => expect(postedUrls).toContain('/api/conversations/chat-race/messages'));
});

it('P1-3 聊天接到实验事件时内嵌地图即时更新徽章和关联列表', async () => {
  class ExperimentStream extends EventTarget {
    static latest: ExperimentStream;
    constructor(readonly url: string) { super(); ExperimentStream.latest = this; }
    close() {}
    push(sequence: number, branch_id: string, status: string) {
      this.dispatchEvent(new MessageEvent('conversation', { data: JSON.stringify({
        sequence, kind: 'research_experiment_updated',
        data: { task_id: 'map-task', branch_id, series_id: 'draft', status },
      }) }));
    }
  }
  vi.stubGlobal('EventSource', ExperimentStream);
  const chat = 'map-chat', branch = 'test-branch', base = '/api/research-tasks/map-task';
  const task = { id: 'map-task', title: '验证实时地图', status: 'open', control_version: 1,
    home_conversation_id: chat, main_branch_id: branch, write_branch_id: branch, conversation_role: 'active',
    conversation_branch_id: branch, viewed_branch_id: branch,
    head: { id: 'map-revision', number: 1, branch_id: branch, state: { phase: 'validation', brief: { goal: '即时同步' } } } };
  let present = false, mapReads = 0;
  configureFetch(async (url) => {
    if (url.endsWith('/research-task') || url.startsWith(base + '?')) return Response.json(task);
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot(chat));
    if (url.startsWith(base + '/map?')) {
      mapReads++;
      return Response.json({ revision_id: 'map-revision', branch_id: branch, number: 1, nodes: [{
        id: 'node', question: '目标主题', status: 'open', required: true, evidence: [], evidence_ids: [], related: [],
        ...(present && { experiment_summary: { series_count: 1, total_runs: 0, active_runs: 0 } }),
      }] });
    }
    if (url.startsWith(base + '/experiment-series?')) return Response.json(present ? [{
      id: 'draft', title: '另一个窗口保存的草稿', branch_id: branch, target_node_id: 'node', status: 'draft',
      auto_loop_config: {}, run_counts: {}, input_manifest: [],
    }] : []);
    if (url.startsWith(base + '/experiments?')) return Response.json({ enabled: true, items: [] });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[`/chat/${chat}`]}><Routes>
    <Route path="/chat/:conversationId" element={<ChatPage />} />
  </Routes></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: /在右侧查看研发任务/ }));
  await user.click(screen.getByRole('button', { name: '目录' }));
  await user.click(screen.getByRole('button', { name: '研究地图' }));
  const frame = document.querySelector('iframe')!;
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  act(() => { window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: frame.contentWindow,
    data: { channel: 'rw-companion-v1', tabId: 'companion:research', token: frame.name.split(':').at(-1), type: 'ready', path: '/research/map-task' } })); });
  render(<MemoryRouter><EmbeddedResearchMap taskId="map-task" branchId={branch} /></MemoryRouter>);
  expect(await screen.findByText('暂无关联实验。')).toBeVisible();
  const updates = ExperimentStream.latest;
  expect(updates.url).toBe(`/api/conversations/${chat}/events?after=1`);
  const before = mapReads;
  present = true;
  await act(async () => updates.push(2, 'other-branch', 'draft'));
  expect(mapReads).toBe(before);
  await act(async () => updates.push(3, branch, 'draft'));
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'refresh', experimentEvent: { task_id:'map-task', branch_id:branch, series_id:'draft', status:'draft' } }), location.origin);
  expect(await screen.findByRole('link', { name: /另一个窗口保存的草稿/ })).toBeVisible();
  expect(screen.getByRole('link', { name: /1 个实验系列/ })).toHaveAttribute('href', expect.stringContaining('node=node'));
  present = false;
  await act(async () => updates.push(4, branch, 'deleted'));
  expect(await screen.findByText('暂无关联实验。')).toBeVisible();
  expect(screen.queryByRole('link', { name: /另一个窗口保存的草稿|1 个实验系列/ })).not.toBeInTheDocument();
});
