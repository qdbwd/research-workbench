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

function editorFixture(state: Partial<typeof skill> = {}, name = 'example', conflict = false) {
  const entry = { ...skill, ...state };
  let body = '初始正文';
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, opts?: RequestInit) => {
    if (url.endsWith('/content')) {
      const data = JSON.parse(String(opts?.body)); writes.push(data);
      if (conflict && writes.length === 1) {
        body = '来自服务端的新正文';
        return Response.json({ detail: '修订已变化' }, { status: 409 });
      }
      return Response.json({ changed: true, path: data.path, skill: { ...entry, revision: 2 } });
    }
    if (url === '/api/skills/example') return Response.json({ ...entry, content: '元信息', body, resources: [
      { path: 'SKILL.md', size: 90, binary: false },
      { path: 'references/checklist.md', size: 20, binary: false },
      { path: 'data.md', size: 1, binary: true },
      { path: 'entry.py', size: 2, binary: false },
    ] });
    if (url.includes('/resource?')) return Response.json({path: 'references/checklist.md', content: '附录原文', binary: false});
    return Response.json(url.startsWith('/api/skills') ? [entry] : []);
  }));
  render(<MemoryRouter initialEntries={['/skills?edit='+name]}><SkillsPage /></MemoryRouter>);
  return writes;
}

it('在线编辑失焦或保存才报错，预览中保存空正文切回并聚焦；恢复后快捷保存', async () => {
  const writes = editorFixture();
  const body = await screen.findByRole('textbox', {name: '技能正文'});
  const save = screen.getByRole('button', {name: '保存修改'});
  expect(save).toBeDisabled();
  await userEvent.clear(body);
  expect(save).toBeEnabled();
  expect(screen.queryByText('正文内容不能为空。')).toBeNull();
  await userEvent.click(screen.getByRole('button', {name:'实时预览'}));
  await userEvent.click(save);
  expect(screen.getByText('正文内容不能为空。')).toBeVisible();
  const input = screen.getByRole('textbox', {name:'技能正文'});
  await waitFor(() => expect(input).toHaveFocus());
  await userEvent.type(input, '核对数据');
  expect(screen.queryByText('正文内容不能为空。')).toBeNull();
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await waitFor(() => expect(writes).toEqual([{expected_revision: 1, path: 'SKILL.md', content:'核对数据', description:skill.description}]));
});

it('切换附录先保护草稿，取消保留，确认放弃后载入且不显示用途输入', async () => {
  editorFixture();
  const body = await screen.findByRole('textbox', {name:'技能正文'});
  await userEvent.type(body, '只有本地');
  const files = screen.getByRole('combobox', {name:'编辑文件'});
  async function pick() {
    await userEvent.click(files);
    expect(screen.queryByRole('option', {name:'data.md'})).toBeNull();
    await userEvent.click(screen.getByRole('option', {name:'references/checklist.md'}));
  }
  await pick();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', {name:'继续编辑'}));
  expect(body).toHaveValue('初始正文只有本地');
  await pick(); await userEvent.click(screen.getByRole('button', {name:'确认放弃'}));
  expect(await screen.findByDisplayValue('附录原文')).toBeVisible();
  expect(screen.queryByRole('textbox', {name:/用途说明/})).toBeNull();
});

it('冲突保留正文及用途，允许复制并加载服务器的最新版本', async () => {
  editorFixture({},'example',true);
  const body = await screen.findByRole('textbox', {name:'技能正文'});
  const user = userEvent.setup();
  await user.clear(body); await user.type(body, '本地正文');
  const desc = screen.getByRole('textbox', {name:/用途说明/});
  await user.clear(desc); await user.type(desc,'本地用途');
  await user.click(screen.getByRole('button',{name:'保存修改'}));
  expect(await screen.findByText(/你的本地草稿已完整保留/)).toBeVisible();
  expect(body).toHaveValue('本地正文');
  expect(screen.getByRole('button',{name:'保存修改'})).toBeDisabled();
  await user.click(screen.getByRole('button',{name:'复制我的草稿'}));
  expect(await navigator.clipboard.readText()).toBe('用途说明：本地用途\n\n本地正文');
  await user.click(screen.getByRole('button',{name:'放弃草稿并加载最新内容'}));
  expect(await screen.findByDisplayValue('来自服务端的新正文')).toBeVisible();
  expect(screen.queryByText('有未保存修改')).toBeNull();
});

it.each([
  ['missing', {}, /不存在/], ['example', {archived_at:'2026-12-01'}, /已归档/],
  ['example', {protection_level:'locked'}, /锁定/], ['example', {managed:false}, /托管|接管/],
] as const)('异常直链 %s %j 给出可关闭的警告而不打开弹窗',async (name, state, reason) => {
  editorFixture(state, name);
  expect(await screen.findByRole('alert')).toHaveTextContent(reason);
  expect(screen.queryByRole('dialog')).toBeNull();
  await userEvent.click(screen.getByRole('button',{name:'关闭提示'}));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('慢附录未返回仍可换回主文件，旧读取被取消且不会污染正文', async () => {
  let release: (r:Response)=>void = ()=>{};
  let incoming: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url:string, options?:RequestInit)=>{
    if(url.includes('/resource?')){
      incoming=options?.signal;
      return new Promise<Response>(resolve=>{release=resolve;});
    }
    if(url==='/api/skills/example') return Response.json({...skill,body:'当前主文件',resources:[
      {path:'SKILL.md',size:2,binary:false},{path:'notes.md',size:2,binary:false},
    ]});
    return Response.json(url.startsWith('/api/skills') ? [skill] : []);
  }));
  render(<MemoryRouter initialEntries={['/skills?edit=example']}><SkillsPage/></MemoryRouter>);
  const files=await screen.findByRole('combobox',{name:'编辑文件'});
  await userEvent.click(files);await userEvent.click(screen.getByRole('option',{name:'notes.md'}));
  await waitFor(()=>expect(incoming).toBeTruthy());
  await userEvent.click(screen.getByRole('combobox',{name:'编辑文件'}));
  await userEvent.click(screen.getByRole('option',{name:'SKILL.md'}));
  expect(incoming!.aborted).toBe(true);
  release(Response.json({path:'notes.md',content:'迟到的旧附录',binary:false}));
  expect(await screen.findByDisplayValue('当前主文件')).toBeVisible();
  expect(screen.queryByDisplayValue('迟到的旧附录')).toBeNull();
});

it('详情加载可重试；保存暂时失败时保留草稿并以原修订重试', async ()=>{
  let reads=0,fail=true;
  const writes:unknown[]=[];
  vi.stubGlobal('fetch', vi.fn(async(url:string,opts?:RequestInit)=>{
    if(url.endsWith('/content')){
      writes.push(JSON.parse(String(opts?.body)));
      if(fail){fail=false;return Response.json({detail:'服务暂时不可用'},{status:503});}
      return Response.json({skill:{...skill,revision:2},path:'SKILL.md',changed:true});
    }
    if(url==='/api/skills/example'){
      if(++reads===1)return Response.json({detail:'暂时无法读取'},{status:503});
      return Response.json({...skill,body:'初始正文',resources:[{path:'SKILL.md',size:2,binary:false}]});
    }
    return Response.json(url.startsWith('/api/skills')?[skill]:[]);
  }));
  render(<MemoryRouter initialEntries={['/skills?edit=example']}><SkillsPage/></MemoryRouter>);
  await userEvent.click(await screen.findByRole('button',{name:'重新加载'}));
  const body=await screen.findByRole('textbox',{name:'技能正文'});
  expect(screen.queryByRole('combobox',{name:'编辑文件'})).toBeNull();
  await userEvent.type(body,'！'); await userEvent.click(screen.getByRole('button',{name:'保存修改'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('服务暂时不可用');
  expect(body).toHaveValue('初始正文！');
  await userEvent.click(screen.getByRole('button',{name:'重试保存'}));
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toHaveLength(2);expect(writes[0]).toEqual(writes[1]);
});

it('冲突后弃稿切换附录须重新获取整包修订，再保存并保留服务端最新主文件', async () => {
  let revision = 1, mainBody = '原始主文件', appendix = '原始附录';
  const writes: Array<{expected_revision: number; path: string; content: string}> = [];
  const detailReads: number[] = [];
  const resources = [
    { path: 'SKILL.md', size: 90, binary: false },
    { path: 'references/checklist.md', size: 20, binary: false },
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/content')) {
      const data = JSON.parse(String(options?.body));
      writes.push(data);
      if (writes.length === 1) {
        revision = 2;
        mainBody = '服务端修订二主文件';
      }
      if (data.expected_revision !== revision) {
        return Response.json({ detail: '修订已变化' }, { status: 409 });
      }
      if (data.path === 'references/checklist.md') appendix = data.content;
      else mainBody = data.content;
      revision++;
      return Response.json({ changed: true, path: data.path, skill: { ...skill, revision } });
    }
    if (url === '/api/skills/example') {
      detailReads.push(revision);
      return Response.json({ ...skill, revision, body: mainBody, resources });
    }
    if (url.includes('/resource?')) return Response.json({
      path: 'references/checklist.md', content: appendix, binary: false,
    });
    return Response.json(url.startsWith('/api/skills') ? [{ ...skill, revision }] : []);
  }));
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/skills?edit=example']}><SkillsPage /></MemoryRouter>);
  const body = await screen.findByRole('textbox', { name: '技能正文' });
  await user.clear(body);
  await user.type(body, '本地待放弃草稿');
  await user.click(screen.getByRole('button', { name: '保存修改' }));
  expect(await screen.findByText(/你的本地草稿已完整保留/)).toBeVisible();
  expect(await screen.findByText(/服务端修订二主文件/)).toBeVisible();
  expect(body).toHaveValue('本地待放弃草稿');
  expect(writes[0]).toMatchObject({ expected_revision: 1, path: 'SKILL.md', content: '本地待放弃草稿' });
  expect(detailReads).toEqual([1, 2]); // 比较请求不应自行替换草稿或编辑基线。

  async function pick(path: string) {
    await user.click(screen.getByRole('combobox', { name: '编辑文件' }));
    await user.click(screen.getByRole('option', { name: path }));
  }
  await pick('references/checklist.md');
  await user.click(screen.getByRole('button', { name: '确认放弃' }));
  expect(await screen.findByDisplayValue('原始附录')).toBeVisible();
  expect(detailReads).toEqual([1, 2, 2]); // 弃稿切换时须再次获取当前包修订，而非复用 revision 1。
  expect(screen.queryByText(/你的本地草稿已完整保留/)).toBeNull();

  await pick('SKILL.md');
  expect(await screen.findByDisplayValue('服务端修订二主文件')).toBeVisible();
  await pick('references/checklist.md');
  const checklist = await screen.findByDisplayValue('原始附录');
  await user.clear(checklist);
  await user.type(checklist, '修订后的附录');
  await user.click(screen.getByRole('button', { name: '保存修改' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({ expected_revision: 2, path: 'references/checklist.md', content: '修订后的附录' });
  expect(revision).toBe(3);
  await user.click(await screen.findByRole('button', { name: '编辑正文' }));
  expect(await screen.findByDisplayValue('服务端修订二主文件')).toBeVisible();
});
