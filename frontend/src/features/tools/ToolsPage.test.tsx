import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../../app/App';

const tools = [
  {
    id: 'builtin:read_source',
    name: 'read_source',
    description: '读取来源',
    source: 'builtin',
    group: 'materials_read',
  },
  {
    id: 'middleware:read_file',
    name: 'read_file',
    description: '读取技能',
    source: 'middleware',
    group: 'skills',
  },
];
function serve(conflict = false) {
  const values:Record<string,boolean> = {'guided-learning':true,'image-generation':false};
  let policy = {
    revision: 0,
    enabled: { 'builtin:read_source': true, 'middleware:read_file': true },
    main_tools: null as string[] | null,
    main_tool_groups: null as string[] | null,
    resolved_main_tools: null as string[] | null,
  };
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/auth/session') return Response.json({auth_enabled:false, authenticated:true, username:null, session_expires_at:null});
      if (path === '/api/settings')
        return Response.json({
          model: 'offline',
          model_calls_enabled: false,
        });
      if (path.split('?')[0] === '/api/skills')
        return Response.json([
          {
            name: 'guided-learning', display_name:'guided-learning', available:true, managed:true, revision:1, policy_revision:policy.revision,
            description: '学习方法',
            version: '1',
            resource: '/skills/guided-learning/SKILL.md',
            enabled: values['guided-learning'],
          },
          {
            name: 'image-generation', display_name:'image-generation', available:false, managed:true, revision:1, policy_revision:policy.revision,
            description: '图片生成',
            version: '1',
            resource: '/skills/image-generation/SKILL.md',
            enabled: false,
            unavailable_reason: '尚未配置生成服务',
          },
        ]);
      if (path === '/api/tools/catalog')
        return Response.json({
          tools,
          groups: [
            { id: 'materials_read', name: '材料读取', tool_ids: ['builtin:read_source'] },
            { id: 'skills', name: '技能读取', tool_ids: ['middleware:read_file'] },
          ],
        });
      if (path === '/api/tools/groups' && init?.method === 'POST') {
        policy = { ...policy, revision: policy.revision + 1 };
        return Response.json({ id: 'review_group' }, { status: 201 });
      }
      if (path === '/api/tools/policy' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        if (conflict || body.expected_revision !== policy.revision) {
          policy = { ...policy, revision: 1 };
          return Response.json({ detail: '工具策略修订已变化，请刷新' }, { status: 409 });
        }
        policy = {
          ...policy,
          ...body,
          revision: policy.revision + 1,
          enabled: { ...policy.enabled, ...body.enabled },
        };
        Object.assign(values,body.skill_enabled??{});
        return Response.json(policy);
      }
      if (path === '/api/tools/policy') return Response.json(policy);
      if (path === '/api/tools/policy/history') return Response.json([policy]);
      if (path.startsWith('/api/tools/effective'))
        return Response.json({
          policy_revision: policy.revision,
          role: null,
          skills: {
            available: policy.enabled['middleware:read_file'],
            explanation: '渐进Skills依赖read_file',
          },
          tools: tools.map((item) => ({
            ...item,
            available: policy.enabled[item.id as keyof typeof policy.enabled],
            unavailable_explanations: policy.enabled[item.id as keyof typeof policy.enabled]
              ? []
              : ['全局已关闭'],
          })),
        });
      if (path === '/api/conversation-projects') return Response.json({ items: [] });
      if (path.startsWith('/api/conversations/page')) return Response.json({ items: [], next_cursor: null });
      return Response.json([]);
    }),
  );
  return sent;
}
function open() {
  window.history.replaceState({}, '', '/tools');
  render(<App />);
}

it('opens tool groups over the current settings and keeps the policy draft', async () => {
  serve();
  open();
  const form = within(await screen.findByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '管理全部工具' }));
  await userEvent.click(screen.getByRole('checkbox', { name: 'read_source' }));
  await userEvent.click(screen.getByRole('button', { name: '完成' }));
  await userEvent.click(screen.getByRole('button', { name: '管理工具组' }));
  const dialog = await screen.findByRole('dialog', { name: '管理工具组' });
  expect(within(dialog).getByRole('searchbox', { name: '搜索工具组' })).toBeVisible();
  expect(window.location.pathname).toBe('/tools');
  await userEvent.keyboard('{Escape}');
  expect(form.getByRole('button', { name: '保存工具配置' })).toBeEnabled();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

it('keeps the page compact and loads effective tools only when requested', async () => {
  const sent = serve();
  open();
  expect(await screen.findByRole('heading', { name: '智能体设置', level: 1 })).toBeVisible();
  expect(screen.getByRole('link', { name: 'MCP 连接' })).toHaveAttribute('href', '/mcp');
  expect(screen.getByRole('link', { name: '子智能体' })).toHaveAttribute('href', '/subagents');
  expect(screen.queryByRole('region', { name: '有效工具预览' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '查看配置历史' })).not.toBeInTheDocument();
  expect(
    vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/tools/effective')),
  ).toBe(false);
  await userEvent.click(await screen.findByRole('button', { name: '查看有效工具' }));
  const preview = within(await screen.findByRole('dialog', { name: '主智能体的有效工具' }));
  expect(await preview.findByText('read_source')).toBeVisible();
  expect(sent).toHaveLength(0);
});

it('shows imported but unavailable skills with reasons without enabling them', async () => {
  const sent = serve();
  open();
  await userEvent.click(await screen.findByRole('link', {name:'前往技能管理 ↗'}));
  expect(window.location.pathname).toBe('/skills');
  const active = within(await screen.findByRole('article',{name:'guided-learning'}));
  expect(active.getByRole('button',{name:'停用'})).toBeEnabled();
  const blocked = within(screen.getByRole('article',{name:'image-generation'}));
  expect(blocked.getByRole('button',{name:'启用'})).toBeDisabled();
  expect(blocked.getByText('尚未配置生成服务')).toBeVisible();
  expect(sent).toHaveLength(0);
});

it('persists skill switches through the versioned policy without changing deployment availability', async () => {
  const sent = serve();
  open();
  await userEvent.click(await screen.findByRole('link',{name:'前往技能管理 ↗'}));
  const card=within(await screen.findByRole('article',{name:'guided-learning'}));
  await userEvent.click(card.getByRole('button',{name:'停用'}));
  await userEvent.click(screen.getByRole('button',{name:'确认停用技能'}));
  await waitFor(() =>
    expect(sent).toEqual([{ expected_revision: 0, skill_enabled: { 'guided-learning': false } }]),
  );
  expect(await card.findByRole('button',{name:'启用'})).toBeEnabled();
  expect(vi.mocked(fetch).mock.calls.filter(([url,opts])=>String(url)==='/api/tools/policy' && opts?.method==='PATCH')).toHaveLength(1);
});

it('saves only changed global flags and refreshes the saved preview', async () => {
  const sent = serve();
  open();
  const form = within(await screen.findByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '管理全部工具' }));
  const global = within(screen.getByRole('dialog', { name: '全局工具开关' }));
  await userEvent.click(global.getByRole('checkbox', { name: /read_source/ }));
  await userEvent.click(global.getByRole('button', { name: '完成' }));
  expect(form.getByText('有未保存修改')).toBeVisible();
  await userEvent.click(form.getByRole('button', { name: '保存工具配置' }));
  await waitFor(() =>
    expect(sent).toEqual([{ expected_revision: 0, enabled: { 'builtin:read_source': false } }]),
  );
  await waitFor(() => expect(screen.queryByText(/有未保存修改/)).toBeNull());
  expect(screen.queryByText(/当前配置修订/)).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: '查看有效工具' }));
  expect(
    await within(screen.getByRole('dialog', { name: '主智能体的有效工具' })).findByText(
      '全局已关闭',
    ),
  ).toBeVisible();
});

it('distinguishes default inheritance, explicit empty selection and selected groups', async () => {
  const sent = serve();
  open();
  let form = within(await screen.findByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '配置选择' }));
  await userEvent.click(form.getByRole('checkbox', { name: '继承全局默认本地工具选择' }));
  await userEvent.click(form.getByRole('button', { name: '完成配置' }));
  await userEvent.click(form.getByRole('button', { name: '保存工具配置' }));
  await waitFor(() =>
    expect(sent[0]).toEqual({ expected_revision: 0, main_tools: [], main_tool_groups: [] }),
  );
  await waitFor(() => expect(screen.queryByText(/有未保存修改/)).toBeNull());
  expect(screen.queryByText(/当前配置修订/)).toBeNull();
  form = within(screen.getByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '配置选择' }));
  await userEvent.click(form.getByRole('button', { name: '选择工具组' }));
  await userEvent.click(screen.getByRole('checkbox', { name: '材料读取' }));
  await userEvent.click(screen.getByRole('button', { name: '完成' }));
  await userEvent.click(form.getByRole('button', { name: '完成配置' }));
  await userEvent.click(form.getByRole('button', { name: '保存工具配置' }));
  await waitFor(() =>
    expect(sent[1]).toEqual({ expected_revision: 1, main_tool_groups: ['materials_read'] }),
  );
  await waitFor(() => expect(screen.queryByText(/有未保存修改/)).toBeNull());
  expect(screen.queryByText(/当前配置修订/)).toBeNull();
  form = within(screen.getByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '配置选择' }));
  await userEvent.click(form.getByRole('checkbox', { name: '继承全局默认本地工具选择' }));
  await userEvent.click(form.getByRole('button', { name: '完成配置' }));
  await userEvent.click(form.getByRole('button', { name: '保存工具配置' }));
  await waitFor(() =>
    expect(sent[2]).toEqual({ expected_revision: 2, main_tools: null, main_tool_groups: null }),
  );
});

it('retains local edits on conflict and reloads only when explicitly discarded', async () => {
  const sent = serve(true);
  open();
  let form = within(await screen.findByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '管理全部工具' }));
  await userEvent.click(
    within(screen.getByRole('dialog', { name: '全局工具开关' })).getByRole('checkbox', {
      name: /read_source/,
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: '完成' }));
  await userEvent.click(form.getByRole('button', { name: '保存工具配置' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('修订已变化');
  await userEvent.click(form.getByRole('button', { name: '管理全部工具' }));
  expect(
    within(screen.getByRole('dialog', { name: '全局工具开关' })).getByRole('checkbox', {
      name: /read_source/,
    }),
  ).not.toBeChecked();
  expect(sent).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: '完成' }));
  await userEvent.click(form.getByRole('button', { name: '放弃本地修改并刷新' }));
  await waitFor(() => expect(screen.queryByText(/有未保存修改/)).toBeNull());
  expect(screen.queryByText(/当前配置修订/)).toBeNull();
  form = within(screen.getByRole('form', { name: '工具策略配置' }));
  await userEvent.click(form.getByRole('button', { name: '管理全部工具' }));
  expect(
    within(screen.getByRole('dialog', { name: '全局工具开关' })).getByRole('checkbox', {
      name: /read_source/,
    }),
  ).toBeChecked();
});

it('does not offer a writable fallback when the policy cannot be loaded and retries explicitly', async () => {
  serve();
  const base = globalThis.fetch;
  let unavailable = true;
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init?: RequestInit) =>
      path === '/api/tools/policy' && unavailable
        ? Promise.resolve(Response.json({ detail: '配置暂时无法读取' }, { status: 503 }))
        : base(path, init),
    ),
  );
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('配置暂时无法读取');
  expect(screen.queryByRole('form', { name: '工具策略配置' })).not.toBeInTheDocument();
  unavailable = false;
  await userEvent.click(screen.getByRole('button', { name: '重试加载配置' }));
  expect(await screen.findByRole('form', { name: '工具策略配置' })).toBeVisible();
});

it.each(['unchanged main-tool confirmation', 'reverted global-tool edit'])(
  'uses the revision advanced by a tool group save after %s', async (path) => {
    const sent = serve();
    const user = userEvent.setup();
    open();
    const form = within(await screen.findByRole('form', { name: '工具策略配置' }));
    if (path === 'unchanged main-tool confirmation') {
      await user.click(form.getByRole('button', { name: '配置选择' }));
      await user.click(screen.getByRole('button', { name: '完成配置' }));
    } else {
      for (const checked of [false, true]) {
        await user.click(form.getByRole('button', { name: '管理全部工具' }));
        const picker = within(screen.getByRole('dialog', { name: '全局工具开关' }));
        const toggle = picker.getByRole('checkbox', { name: 'read_source' });
        await user.click(toggle);
        expect((toggle as HTMLInputElement).checked).toBe(checked);
        await user.click(picker.getByRole('button', { name: '完成' }));
      }
    }
    expect(form.getByRole('button', { name: '保存工具配置' })).toBeDisabled();
    await user.click(form.getByRole('button', { name: '管理工具组' }));
    await user.click(screen.getByRole('button', { name: '创建工具组' }));
    const group = within(screen.getByRole('region', { name: '创建工具组' }));
    await user.type(group.getByRole('textbox', { name: '工具组名称' }), '审查复验');
    await user.click(group.getByRole('button', { name: '保存工具组' }));
    await user.click(await screen.findByRole('button', { name: '关闭工具组' }));
    await waitFor(() => expect(form.getByRole('button', { name: '管理全部工具' })).toBeEnabled());
    await user.click(form.getByRole('button', { name: '管理全部工具' }));
    await user.click(screen.getByRole('checkbox', { name: 'read_source' }));
    await user.click(screen.getByRole('button', { name: '完成' }));
    await user.click(form.getByRole('button', { name: '保存工具配置' }));
    await waitFor(() => expect(sent).toEqual([
      { expected_revision: 1, enabled: { 'builtin:read_source': false } },
    ]));
  },
);
