import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChatPage } from './ChatPage';
import { testSnapshot, testTurn } from './thread/testSnapshot';
import { filePreview } from './preview/spec';
import { DocumentReader } from '../../shared/ui/DocumentReader';
import { Markdown } from '../../shared/ui/components';
import { GenericPreview } from './preview/GenericPreview';
import { renderDomainPreview } from './preview/DomainPreview';
import { TurnView } from './thread/TurnView';
import { DraftStore } from './drafts/store';
import { dispatchSubmission } from './drafts/submission';
import { ApiError } from '../../shared/api/api';
import { act } from '@testing-library/react';
import { parseLineAnchor, classifyObject } from '../../shared/ui/lineAnchor';
import { localImage } from './images/attachments';
import { readImageBytes } from './images/imageBytes';
import { ScriptReaderPage } from './preview/ScriptReaderPage';
import { PreviewPane } from './preview/PreviewPane';
import { readFileSync } from 'node:fs';
import visionServer from '../../../e2e/vision_server.py?raw';
import frontendTsconfig from '../../../tsconfig.json';

const img = (id: string) => ({
  id,
  kind: 'image' as const,
  filename: id + '.png',
  mime_type: 'image/png',
  bytes_size: 33,
  width: 32,
  height: 24,
  url: '/api/conversations/c/attachments/' + id,
});
let namespace: string;
beforeEach(() => {
  namespace = crypto.randomUUID();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});
function mockChat(vision = true) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, o?: RequestInit) => {
    if (o?.method) calls.push({ url, method: o.method, body: o.body });
    if (url === '/api/client-state') return Response.json({ namespace, contract_version: 1 });
    if (url.includes('model-capabilities'))
      return Response.json({ supports_vision: vision, levels: [] });
    if (url.endsWith('/snapshot')) return Response.json(testSnapshot('c'));
    if (url.endsWith('/attachments') && o?.method === 'POST') {
      const file = (o.body as FormData).get('file') as File;
      return Response.json(
        {
          ...img(file.name.split('.')[0]),
          conversation_id: 'c',
          status: 'staged',
          created_at: '2026-01-01',
        },
        { status: 201 },
      );
    }
    if (url.endsWith('/messages')) return Response.json({ id: 'run' });
    if (url === '/api/conversations' && o?.method === 'POST') return Response.json({ id: 'c' });
    if (url.endsWith('runtime-settings'))
      return Response.json({ permission_mode: 'ask', reasoning_effort: 'default', revision: 0 });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
  return calls;
}
function chat(route = '/chat/c') {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/" element={<ChatPage />} />
        <Route path="/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}
const png = (name: string) => new File(['png'], name + '.png', { type: 'image/png' });
const composer = () => screen.getByRole('textbox', { name: '发送给研发助手的消息' });
const sendButton = () => screen.getByRole('button', { name: '发送' });
it('M10 三入口上传，超量、大小、类型错误不清空合规图；可纯图提交', async () => {
  const calls = mockChat();
  chat();
  await waitFor(() => expect(composer()).toBeEnabled());
  fireEvent.paste(composer(), { clipboardData: { files: [png('A')], items: [] } });
  await screen.findByAltText('A.png');
  fireEvent.drop(composer().closest('form')!, { dataTransfer: { files: [png('B')] } });
  await screen.findByAltText('B.png');
  fireEvent.click(screen.getByRole('button', { name: '更多设置与材料' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '添加图片' }));
  fireEvent.change(screen.getByLabelText('选择图片文件'), {
    target: {
      files: [
        png('C'),
        new File(['bad'], 'bad.txt', { type: 'text/plain' }),
        new File([new Uint8Array(10485761)], 'large.png', { type: 'image/png' }),
        png('D'),
        png('E'),
        png('F'),
      ],
    },
  });
  await screen.findByAltText('E.png');
  expect(screen.getByRole('alert')).toHaveTextContent(/bad.txt/);
  expect(screen.getByRole('alert')).toHaveTextContent(/large.png/);
  expect(screen.getByRole('alert')).toHaveTextContent(/F.png/);
  expect(screen.getByAltText('A.png')).toBeVisible();
  await waitFor(() => expect(sendButton()).toBeEnabled());
  fireEvent.click(sendButton());
  await waitFor(() => expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(true));
  expect(JSON.parse(String(calls.find((c) => c.url.endsWith('/messages'))!.body))).toMatchObject({
    content: '',
    attachment_ids: ['A', 'B', 'C', 'D', 'E'],
  });
});
it('M10 新对话选图不创建空对话，发送后才创建、上传、发消息', async () => {
  const calls = mockChat();
  chat('/');
  await waitFor(() => expect(composer()).toBeEnabled());
  fireEvent.paste(composer(), { clipboardData: { files: [png('local')], items: [] } });
  await screen.findByAltText('local.png');
  expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  await waitFor(() => expect(sendButton()).toBeEnabled());
  fireEvent.click(sendButton());
  await waitFor(() =>
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
      '/api/conversations',
      '/api/conversations/c/attachments',
      '/api/conversations/c/messages',
    ]),
  );
});
it('M10 429 草稿完整保留，材料、向量和深度搜索不被图片覆盖', async () => {
  const store = new DraftStore(namespace);
  let row = await store.open({ conversationId: 'c' });
  row = await store.save(row.scope, {
    ...row.data,
    content: '保留',
    attachments: [img('A')],
    selected: ['source'],
    ragScope: 'collections',
    collectionIds: ['vector'],
    deepSearch: true,
  });
  row = await store.prepare(row.scope, row.revision, 'send');
  expect(row.pending?.body).toMatchObject({
    attachment_ids: ['A'],
    source_ids: ['source'],
    deep_search: true,
    collection_ids: ['vector'],
  });
  const http = {
    get: vi.fn(),
    post: vi
      .fn()
      .mockRejectedValue(new ApiError('限流', 429, undefined, undefined, undefined, undefined, 1)),
  };
  // Cooldown is shared across mounted chats, but this example must not block the next test.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    const after = await dispatchSubmission(store, row.scope, true, http);
    expect(after.data).toEqual(row.data);
    expect(after.pending).toBeNull();
  } finally {
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
  }
});
it('M10 纯文本模型阻止带图提交；一键移除后纯文本可发', async () => {
  const store = new DraftStore(namespace);
  const row = await store.open({ conversationId: 'c' });
  await store.save(row.scope, { ...row.data, content: '继续', attachments: [img('A')] });
  const calls = mockChat(false);
  chat();
  await screen.findByText(/当前模型不支持看图/);
  expect(sendButton()).toBeDisabled();
  const remove = screen.getByRole('button', { name: '移除全部图片' });
  await waitFor(() => expect(remove).toBeEnabled());
  fireEvent.click(remove);
  await waitFor(() => expect(remove).not.toBeInTheDocument());
  await waitFor(() => expect(sendButton()).toBeEnabled());
  expect(calls.some((x) => x.method === 'DELETE' && x.url.endsWith('/A'))).toBe(true);
});
const turn = (ids: string[]) => ({
  ...testTurn({ id: 'r', status: 'completed' }),
  user_message: {
    id: 'm',
    run_id: 'r',
    role: 'user' as const,
    content: '',
    created_at: '',
    attachments: ids.map(img),
  },
});
const turnProps = { anchor: null, onFork: vi.fn(), forkBusy: false };
it.each([['A'], ['A', 'B', 'C']].map((ids) => [ids] as const))(
  'M11 网格与灯箱方向键、下载、Esc 焦点归还 %j',
  async (ids) => {
    render(
      <MemoryRouter>
        <TurnView {...turnProps} turn={turn(ids)} />
      </MemoryRouter>,
    );
    const start = screen.getByRole('button', { name: '大图预览：A.png' });
    expect(start.closest('.bubble-img-grid')).toHaveClass('cols-' + ids.length);
    start.focus();
    fireEvent.click(start);
    const close = screen.getByRole('button', { name: '关闭大图预览' });
    await waitFor(() => expect(close).toHaveFocus());
    if (ids.length > 1) {
      fireEvent.keyDown(close, { key: 'ArrowRight' });
      expect(screen.getByRole('link', { name: '下载原图' })).toHaveAttribute('download', 'B.png');
      fireEvent.keyDown(close, { key: 'ArrowLeft' });
    } else expect(screen.queryByRole('button', { name: '下一张' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '下载原图' })).toHaveAttribute('download', 'A.png');
    fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => expect(start).toHaveFocus());
  },
);
it('M11 内联编辑保留原图，移除原图后 novision 可发纯文本', async () => {
  const edit = vi.fn();
  render(
    <MemoryRouter>
      <TurnView
        {...turnProps}
        turn={turn(['A', 'B'])}
        onEdit={edit}
        vision={{ supports_vision: false }}
      />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: '编辑并从此重发' }));
  expect(sendButton()).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '移除原图' }));
  expect(sendButton()).toBeDisabled();
  fireEvent.change(screen.getByLabelText('编辑消息'), { target: { value: '纯文本' } });
  fireEvent.click(sendButton());
  await waitFor(() => expect(edit).toHaveBeenCalledWith('m', '纯文本', []));
});
it.each([false, true])(
  'M12 inspect_image 对象/JSON 回执安全打开图片并在离开时释放 %s',
  async (string) => {
    const open = vi.fn();
    const result = {
      status: 'ok',
      preview_url: '/api/workspace/download?path=a.png',
      filename: 'a.png',
      width: 32,
      height: 24,
      bytes_size: 33,
    };
    const t = {
      ...turn([]),
      items: [
        {
          id: 'tool',
          kind: 'tool_call' as const,
          name: 'inspect_image',
          status: 'completed',
          result: string ? JSON.stringify(result) : result,
        },
      ],
    };
    const view = render(
      <MemoryRouter>
        <TurnView {...turnProps} turn={t} onOpenPreview={open} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /已思考/ }));
    expect(screen.getByText('查看图片')).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: /查看原图/ }));
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'image', endpoint: result.preview_url });
    const fetch = vi.fn(
      async () => new Response(new Uint8Array([97, 98, 99]), { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const create = vi.fn(() => 'blob:test');
    const revoke = vi.fn();
    Object.defineProperties(URL, {
      createObjectURL: { configurable: true, value: create },
      revokeObjectURL: { configurable: true, value: revoke },
    });
    view.rerender(
      <MemoryRouter>
        <GenericPreview spec={open.mock.calls[0][0]} />
      </MemoryRouter>,
    );
    expect(await screen.findByAltText('a.png')).toHaveAttribute('src', 'blob:test');
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:test');
    expect((fetch.mock.calls as unknown as [string, RequestInit][])[0][1].signal?.aborted).toBe(
      true,
    );
  },
);
it.each([
  ['/files?path=x.py#L2-L3', 'workspace', 'code'],
  ['/api/workspace/preview?path=x.py&line=2&end_line=3', 'workspace', 'code'],
  ['/deliveries/id#L2-3', 'delivery', 'file'],
  ['/research/t/experiments/a/script#L2-L3', 'experiment_script', 'code'],
  ['/research/t/experiment-series/s/verifier#L2-L3', 'experiment_verifier', 'code'],
  ['/research/t/evidence/e', 'excerpt', 'file'],
  ['/knowledge/k', 'knowledge', 'book'],
  ['/api/web-snapshots/k', 'web_snapshot', 'globe'],
  ['/files?path=x.png', 'image', 'image'],
])('M13 正文 %s 的图标、拦截与源文件身份', (href, kind, icon) => {
  const open = vi.fn();
  render(
    <MemoryRouter>
      <Markdown text={'[对象](' + href + ')'} onOpenFile={open} />
    </MemoryRouter>,
  );
  const link = screen.getByRole('link', { name: '对象' });
  expect(link).toHaveClass('inline-obj-link');
  expect(link.querySelector('svg')).toHaveAttribute('data-object-icon', icon);
  fireEvent.click(link);
  expect(open).toHaveBeenCalledWith(href, '对象', link);
  const p = filePreview(href, '对象');
  expect(p?.kind).toBe(kind);
  if (href.includes('L2') || href.includes('line=2')) {
    expect(p).toMatchObject({ line: 2, endLine: 3 });
    expect(filePreview(href.replace('L2', 'L1'), '其它')?.id).toBe(p?.id);
  }
});
it('M13 区间完整高亮与越界提示；脚本缺失温和提示', async () => {
  const view = render(
    <MemoryRouter>
      <DocumentReader text={'a\nb\nc'} line={2} endLine={3} />
    </MemoryRouter>,
  );
  expect(
    [...view.container.querySelectorAll('.focused-line')].map((el) => el.getAttribute('data-line')),
  ).toEqual(['2', '3']);
  view.rerender(
    <MemoryRouter>
      <DocumentReader text={'a\nb\nc'} line={99} />
    </MemoryRouter>,
  );
  expect(screen.getByText(/超出当前文件长度/)).toHaveTextContent('99');
  expect(view.container.querySelector('.focused-line')).toHaveAttribute('data-line', '3');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ detail: 'missing' }, { status: 404 })),
  );
  view.rerender(
    <MemoryRouter>
      {renderDomainPreview(filePreview('/research/t/experiments/a/script', '脚本')!)}
    </MemoryRouter>,
  );
  expect(await screen.findByText(/已被移动或删除/)).toBeVisible();
});

it('M13 已展开的 Markdown 再点同一文档行号时切换到源文本', () => {
  const v = render(
    <MemoryRouter>
      <DocumentReader text={'# header\nsecond\nthird'} markdown />
    </MemoryRouter>,
  );
  expect(screen.getByRole('heading', { name: 'header' })).toBeVisible();
  v.rerender(
    <MemoryRouter>
      <DocumentReader text={'# header\nsecond\nthird'} markdown line={2} endLine={3} />
    </MemoryRouter>,
  );
  expect(
    [...v.container.querySelectorAll('.focused-line')].map((n) => n.getAttribute('data-line')),
  ).toEqual(['2', '3']);
});
it('M13 代码交付按文件名渲染而不是普通文档', () => {
  render(
    <MemoryRouter>
      <Markdown text={'[**tool.ts**](/deliveries/abc#L2-L3)'} />
    </MemoryRouter>,
  );
  expect(screen.getByRole('link', { name: 'tool.ts' }).querySelector('svg')).toHaveAttribute(
    'data-object-icon',
    'code',
  );
});
it('M11 内联编辑允许保留一张旧图和添加一张新图，零字可重发', async () => {
  const onEdit = vi.fn();
  render(
    <MemoryRouter>
      <TurnView
        {...turnProps}
        turn={turn(['A', 'B'])}
        onEdit={onEdit}
        vision={{ supports_vision: true }}
      />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: '编辑并从此重发' }));
  fireEvent.click(screen.getByRole('button', { name: '移除图片 A.png' }));
  fireEvent.paste(screen.getByLabelText('编辑消息'), {
    clipboardData: { files: [png('New')], items: [] },
  });
  await screen.findByAltText('New.png');
  await waitFor(() => expect(sendButton()).toBeEnabled());
  fireEvent.click(sendButton());
  await waitFor(() =>
    expect(onEdit).toHaveBeenCalledWith('m', '', [
      expect.objectContaining({ id: 'B' }),
      expect.objectContaining({ filename: 'New.png', file: expect.anything() }),
    ]),
  );
});
it('M13 通过同一分栏路由打开工作区、交付、实验与裁判脚本；同一文件更新范围不重开', async () => {
  const root = Array.from({ length: 330 }, (_, i) => 'line ' + (i + 1)).join('\n');
  const links = [
    '[工作区](/files?path=s.py#L284-L302)',
    '[同一文件](/files?path=s.py#L10-L20)',
    '[交付](/deliveries/abc#L10-L20)',
    '[实验](/research/t/experiments/a/script#L284-L302)',
    '[裁判](/research/t/experiment-series/b/verifier#L5-L12)',
  ].join(' ');
  mockChat();
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, o?: RequestInit) => {
    if (url.endsWith('/snapshot'))
      return Response.json(
        testSnapshot('c', {
          turns: [
            testTurn({ id: 'r', items: [{ id: 'md', kind: 'assistant_text', content: links }] }),
          ],
        }),
      );
    if (url.includes('/api/workspace/preview') || url.includes('/api/deliveries/'))
      return Response.json({ name: '脚本', text: root });
    if (url.includes('/api/research-tasks/'))
      return Response.json({ experiment_script: root, verifier_script: root });
    return original(url, o);
  });
  const v = chat();
  for (const [name, first, last, tabs] of [
    ['工作区', 284, 302, 1],
    ['同一文件', 10, 20, 1],
    ['交付', 10, 20, 2],
    ['实验', 284, 302, 3],
    ['裁判', 5, 12, 4],
  ] as const) {
    fireEvent.click(await screen.findByRole('link', { name }));
    await waitFor(() => {
      const selected = [...v.container.querySelectorAll('.focused-line')];
      expect(selected.map((n) => Number(n.getAttribute('data-line')))).toEqual(
        Array.from({ length: last - first + 1 }, (_, i) => first + i),
      );
      expect(screen.getAllByRole('tab')).toHaveLength(tabs);
    });
  }
});
it('M10 排队编辑保留未删原图并仅 PATCH 引用，不 DELETE 已绑定原件', async () => {
  const calls = mockChat();
  const prior = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, o?: RequestInit) =>
    url.endsWith('/snapshot')
      ? Response.json(
          testSnapshot('c', {
            queue: {
              items: [
                {
                  id: 'q',
                  content: '排队',
                  conversation_sequence: 1,
                  attachments: [img('A'), img('B')],
                },
              ],
              total: 1,
              next_after: null,
            },
          }),
        )
      : prior(url, o),
  );
  chat();
  fireEvent.click(await screen.findByRole('button', { name: '编辑排队消息' }));
  const remove = screen.getByRole('button', { name: '移除图片 A.png' });
  await waitFor(() => expect(remove).toBeEnabled());
  fireEvent.click(remove);
  await waitFor(() => expect(remove).not.toBeInTheDocument());
  const save = screen.getByRole('button', { name: '保存排队修改' });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
  const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/q/queued-message'));
  expect(JSON.parse(String(patch?.body))).toMatchObject({ content: '排队', attachment_ids: ['B'] });
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
});
it('M10 仅在有历史图片时给纯文本续聊温和提示', async () => {
  mockChat(false);
  const prior = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, o?: RequestInit) =>
    url.endsWith('/snapshot')
      ? Response.json(testSnapshot('c', { turns: [turn(['A'])] }))
      : prior(url, o),
  );
  chat();
  expect(await screen.findByText(/历史消息中的图片在纯文本续聊时/)).toBeVisible();
  fireEvent.change(composer(), { target: { value: '继续' } });
  await waitFor(() => expect(sendButton()).toBeEnabled());
});

/* Round 1: reproduce each intercepted defect on the original implementation. */
function setupQueueConflict(detail = '') {
  const calls = mockChat();
  const prior = globalThis.fetch;
  class Events extends EventTarget {
    static current: Events;
    constructor() { super(); Events.current=this; }
    close() {}
  }
  vi.stubGlobal('EventSource', Events);
  vi.stubGlobal('fetch', async (url: string, o?: RequestInit) => {
    if(url.endsWith('/snapshot')) return Response.json(testSnapshot('c', {
      turns:[testTurn({id:'q',status:'queued',queued_behind:true})],
      queue:{items:[{id:'q',content:'排队文字',conversation_sequence:2,attachments:[img('Borrowed')]}],total:1,next_after:null}
    }));
    if(url.endsWith('/q/queued-message') && o?.method==='PATCH' && detail)
      return Response.json({detail,code:'conflict'},{status:409});
    return prior(url,o);
  });
  chat();
  return {calls, claim:()=>act(()=>{Events.current.dispatchEvent(new MessageEvent('conversation',{data:JSON.stringify({
    sequence:2,kind:'turn_started',run_id:'q',data:{turn:{status:'running',queued_behind:false}}
  })}));})};
}
it('R1 A-P0-1 队列编辑禁加图（菜单、缩略条、粘贴、拖入）仍可移除', async()=>{
  const {calls}=setupQueueConflict();
  fireEvent.click(await screen.findByRole('button',{name:'编辑排队消息'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'移除图片 Borrowed.png'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'更多设置与材料'}));
  expect(screen.getByRole('menuitem',{name:'添加图片'})).toBeDisabled();
  expect(document.querySelector('.staged-add-more')).toBeNull();
  expect(screen.getByRole('menuitem',{name:'添加图片'})).toHaveAccessibleDescription('编辑排队消息仅支持保留或移除已有图片');
  fireEvent.paste(composer(),{clipboardData:{files:[png('paste')],items:[]}});
  fireEvent.drop(composer().closest('form')!,{dataTransfer:{files:[png('drop')]}});
  await act(async()=>{await new Promise(r=>setTimeout(r,15));});
  expect(calls.filter(x=>x.method==='POST' && x.url.endsWith('/attachments'))).toHaveLength(0);
  expect(screen.queryByAltText('paste.png')).toBeNull();
});
it.each(['snapshot','conflict'])('R1 A-P0-1 领取后 %s 仅回填文字，不把绑定原图塞入普通草稿',async(mode)=>{
  const {claim}=setupQueueConflict('该消息已开始执行或已离开队列');
  fireEvent.click(await screen.findByRole('button',{name:'编辑排队消息'}));
  const save=screen.getByRole('button',{name:'保存排队修改'});
  await waitFor(()=>expect(save).toBeEnabled());
  fireEvent.change(composer(),{target:{value:'抢占前的修改'}});
  if(mode==='snapshot') claim(); else fireEvent.click(save);
  await waitFor(()=>expect(screen.queryByRole('button',{name:'保存排队修改'})).toBeNull());
  expect(composer()).toHaveValue('抢占前的修改');
  expect(composer().closest('form')!.querySelector('.staged-thumb')).toBeNull();
  expect(await screen.findByText(/图片.*(原消息|未带入|不会带入)/)).toBeVisible();
});
it('R1 A-P0-1 其他业务 409 不将排队编辑误判为已执行',async()=>{
  setupQueueConflict('只能保留或移除本消息的图片');
  fireEvent.click(await screen.findByRole('button',{name:'编辑排队消息'}));
  const save=screen.getByRole('button',{name:'保存排队修改'});
  await waitFor(()=>expect(save).toBeEnabled());
  fireEvent.click(save);
  expect(await screen.findByText(/只能保留或移除本消息的图片/)).toBeVisible();
  expect(save).toBeInTheDocument();
  expect(screen.queryByText('该消息已开始执行')).toBeNull();
});
it('R1 A-P0-2 上传失败只回滚失败 local 占位，可发送此前合法图片', async()=>{
  const calls=mockChat(), prior=globalThis.fetch;
  vi.stubGlobal('fetch',async(url:string,o?:RequestInit)=>{
    if(url.endsWith('/attachments') && o?.method==='POST' && ((o.body as FormData).get('file') as File).name==='Bad.png')
      return Response.json({detail:'该图片上传失败'},{status:422});
    return prior(url,o);
  });
  chat(); await waitFor(()=>expect(composer()).toBeEnabled());
  fireEvent.paste(composer(),{clipboardData:{files:[png('Good'),png('Bad')],items:[]}});
  await screen.findByText(/该图片上传失败/);
  expect(screen.queryByAltText('Bad.png')).toBeNull();
  expect(screen.getByAltText('Good.png')).toBeVisible();
  await waitFor(()=>expect(sendButton()).toBeEnabled());fireEvent.click(sendButton());
  await waitFor(()=>expect(JSON.parse(String(calls.find(x=>x.url.endsWith('/messages'))?.body))).toMatchObject({attachment_ids:['Good']}));
});
it.each([[404, 'not_found'],[409,'attachment_already_attached']] as const)('R1 A-P1-1 移除已失效/另页已发的引用 %i %s',async(status,code)=>{
  const store=new DraftStore(namespace), r=await store.open({conversationId:'c'});
  await store.save(r.scope,{...r.data,attachments:[img('Taken'),img('Keep')]});
  mockChat();const prior=globalThis.fetch, deletes:string[]=[];
  vi.stubGlobal('fetch',async(url:string,o?:RequestInit)=>{
    if(o?.method==='DELETE'){deletes.push(url);return Response.json({detail:'远端已变更',code},{status});}
    return prior(url,o);
  });
  chat();const remove=await screen.findByRole('button',{name:'移除图片 Taken.png'});
  await waitFor(()=>expect(remove).toBeEnabled());fireEvent.click(remove);
  await waitFor(()=>expect(screen.queryByAltText('Taken.png')).toBeNull());
  expect(screen.getByAltText('Keep.png')).toBeVisible();
  expect(deletes).toEqual(['/api/conversations/c/attachments/Taken']);
});
it('R1 A-P1-1 初次发送 409 attachment_already_attached 明确拒绝，可返回编辑',async()=>{
  const store=new DraftStore(namespace);let row=await store.open({conversationId:'c'});
  row=await store.save(row.scope,{...row.data,attachments:[img('Taken')]});
  row=await store.prepare(row.scope,row.revision,'send');
  const result=await dispatchSubmission(store,row.scope,true,{get:vi.fn(),post:vi.fn().mockRejectedValue(new ApiError('已绑定',409,'attachment_already_attached'))});
  expect(result.pending).toMatchObject({state:'rejected',uncertain:false});
  expect((await store.releasePending(row.scope,result.pending!.id)).data.attachments).toEqual([img('Taken')]);
});
it('R1 A-P1-2 带图进入研发：禁加图、可见原因、一键清图保留正文',async()=>{
  const store=new DraftStore(namespace),r=await store.open({conversationId:'c'});
  await store.save(r.scope,{...r.data,content:'研发目标',researchMode:true,attachments:[img('A')]});
  mockChat();chat();
  const start=await screen.findByRole('button',{name:'开始研发'});
  expect(start).toBeDisabled();
  expect(await screen.findByText(/发起研发专题仅支持文字/)).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'更多设置与材料'}));
  expect(screen.getByRole('menuitem',{name:'添加图片'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:'移除全部图片'}));
  await waitFor(()=>expect(screen.queryByAltText('A.png')).toBeNull());
  expect(composer()).toHaveValue('研发目标');await waitFor(()=>expect(start).toBeEnabled());
});
it('R1 A-P1-3 新建会话按键与待发快照只含轻量图片引用',async()=>{
  const store=new DraftStore(namespace), r=await store.open({newId:'binary'});
  const pic=await localImage(new File([new Uint8Array(3*1024*1024)],'big.png',{type:'image/png'}));
  for(const content of ['a','ab','abc']) {
    const saved=await store.save(r.scope,{...r.data,content,attachments:[pic]});
    const data=saved.data.attachments![0];
    expect(Object.prototype.toString.call(data.file)).not.toBe('[object ArrayBuffer]');
    expect(data.id).toBe(pic.id);
    expect(JSON.stringify(data).length).toBeLessThan(1000);
  }
  const saved=await store.read(r.scope);
  const pending=(await store.prepare(r.scope,saved.revision,'send')).pending!;
  expect(pending.body.attachment_ids).toEqual([]);
  expect(pending.data.attachments![0]).toEqual(saved.data.attachments![0]);
});

it('R1 B-P1-1 inspect_image 与正文共享同一文件标签、元数据及合法全屏地址',()=>{
  const open=vi.fn(), endpoint='/api/workspace/download?path=outputs%2Fchart.png';
  const receipt={status:'ok',preview_url:endpoint,filename:'chart.png',width:640,height:332,bytes_size:983};
  const t={...turn([]),items:[{id:'i',kind:'tool_call' as const,name:'inspect_image',status:'completed',result:receipt}]};
  render(<MemoryRouter><TurnView {...turnProps} turn={t} onOpenPreview={open}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('button',{name:/已思考/})); fireEvent.click(screen.getByRole('link',{name:/查看原图/}));
  const body=filePreview('/files?path=outputs%2Fchart.png','图')!;
  expect(open.mock.calls[0][0]).toMatchObject({id:body.id,fullUrl:body.fullUrl,endpoint,width:640,height:332,bytes_size:983});
});
it('R1 B-P1-1 浏览器截屏指向实际 reader 而非 API',()=>{
  const open=vi.fn(), endpoint='/api/runs/run-a/artifacts/art-b/image';
  const t={...turn([]),items:[{id:'t',kind:'tool_call' as const,name:'browser_capture',status:'completed',capture:{image_url:endpoint,artifact_id:'art-b'}}]};
  render(<MemoryRouter><TurnView {...turnProps} turn={t} onOpenPreview={open}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('button',{name:/已思考/}));fireEvent.click(document.querySelector('[data-item-id="t"] > button')!);
  fireEvent.click(screen.getByRole('link',{name:/查看浏览器截图/}));
  expect(open.mock.calls[0][0]).toMatchObject({fullUrl:'/runs/run-a/artifacts/art-b',endpoint});
});
it.each(['','/api/image-only'])('R1 B-P1-1 缺失或 API 地址 %s 不显示全屏链接',(fullUrl)=>{
  const spec={id:'no-page',label:'图',kind:'image' as const,endpoint:'/api/image-only',fullUrl};
  render(<MemoryRouter><PreviewPane narrow={false} tabs={[spec]} active={spec} close={vi.fn()} activate={vi.fn()} collapse={vi.fn()} renderDomain={()=> <div/>}/></MemoryRouter>);
  expect(screen.queryByRole('link',{name:/全屏打开/})).toBeNull();
});
it('R1 B-P1-2 独立 DocumentReader 在全局样式获得行高亮和警示条',()=>{
  const globalCss=readFileSync('src/styles/content.css','utf8');
  const chatImageCss=readFileSync('src/features/chat/images/images.css','utf8');
  expect(globalCss).toMatch(/\.document-reader\s+\.document-code\s+\.focused-line\s*\{[^}]*2px[^}]*#225d4d/i);
  expect(globalCss).toMatch(/\.banner-warn\s*\{/);
  expect(chatImageCss).not.toMatch(/\.document-reader\s+\.document-code\s+\.focused-line|\.banner-warn\s*\{/);
});
it('R1 B-P1-3 M14 启动器显式锁定冻结的离线模型与提供商档案',()=>{
  expect(visionServer).toMatch(/agent_model\s*=\s*["']deepseek-flash["']/);
  expect(visionServer).toMatch(/openai_base_url\s*=\s*["']https:\/\/api\.deepseek\.com["']/);
  expect(visionServer).toMatch(/model_calls_enabled\s*=\s*False/);
});
it('R1 B-P1-3 e2e 文件受 TypeScript 工程覆盖',()=>{
  expect(frontendTsconfig.include).toContain('e2e');
});
it.each(['https://outside.invalid/img.png','//outside.invalid/img.png','data:text/plain,not-an-image','/api/../outside.png'])(
  'R1 B-P2-4 不为非许可的图片回执 %s 提供可打开入口',(endpoint)=>{
    const t={...turn([]),items:[{id:'i',kind:'tool_call' as const,name:'inspect_image',status:'completed',result:{status:'ok',preview_url:endpoint,filename:'invalid.png'}}]};
    render(<MemoryRouter><TurnView {...turnProps} turn={t} onOpenPreview={vi.fn()}/></MemoryRouter>);
    fireEvent.click(screen.getByRole('button',{name:/已思考/}));
    expect(screen.queryByRole('link',{name:/查看原图/})).toBeNull();
  });
it('R1 B-P2-2/4 非法 URL、反向、零、负数及中文编码工作区路径',()=>{
  expect(parseLineAnchor('https://[')).toEqual({});
  expect(parseLineAnchor('/files?path=x#L0')).toEqual({});
  expect(parseLineAnchor('/files?path=x&line=-2')).toEqual({});
  expect(parseLineAnchor('/files?path=x#L8-L4')).toEqual({line:8,endLine:8});
  expect(classifyObject('/workspace?path='+encodeURIComponent('文件/中文.py')+'#L2-L3')).toMatchObject({id:'workspace:文件/中文.py',line:2,endLine:3});
  expect(classifyObject('/research/t/experiment-series/s/verifier')).toMatchObject({seriesId:'s'});
  expect(classifyObject('/deliveries/d','tool.ts（第 10–20 行）')).toMatchObject({icon:'code'});
});

it('R1 B-P1-3 浏览器用例不依赖启动 cwd 且监听三类运行错误',()=>{
  const spec=readFileSync('e2e/multimodal-vision.spec.ts','utf8');
  expect(spec).toContain('import.meta.url');
  expect(spec).toMatch(/mkdir(Sync)?\(/);
  for(const event of ['pageerror','console','response']) expect(spec).toContain("page.on('"+event+"'");
});

it('R1 A-P1-3 图像写入只发生一次；回读草稿、连续按键和移除图片的生命周期',async()=>{
  const put=vi.spyOn(IDBObjectStore.prototype,'put');
  const store=new DraftStore(namespace);
  const row=await store.open({newId:'draft'});
  const image=await localImage(png('persistent'));
  expect(typeof image.file).toBe('string');
  const mediaWrites=()=>put.mock.contexts.filter(table=>table instanceof IDBObjectStore && table.name==='bytes').length;
  expect(mediaWrites()).toBe(1);
  let saved=row;
  for(const content of ['a','ab','abc']) saved=await store.save(row.scope,{...saved.data,content,attachments:[image]});
  const reopened=await new DraftStore(namespace).open({newId:'draft'});
  expect(reopened.data.attachments).toEqual([image]);
  expect(Array.from(new Uint8Array(await readImageBytes(image.file!)))).toEqual([112,110,103]);
  expect(mediaWrites()).toBe(1);
  await store.save(row.scope,{...saved.data,attachments:[]});
  await expect(readImageBytes(image.file!)).rejects.toThrow(/找不到暂存/);
});
it('R1 A-P1-3 单图超配额拒收但后续草稿仍写入实际 IndexedDB',async()=>{
  const original=IDBObjectStore.prototype.put;
  const put=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,...args){
    if(this.name==='bytes') throw new DOMException('配额不足','QuotaExceededError');
    return original.apply(this,args);
  });
  await expect(localImage(png('quota'))).rejects.toThrow(/暂存/);
  const store=new DraftStore(namespace), row=await store.open({newId:'after-quota'});
  await store.save(row.scope,{...row.data,content:'仍然持久化'});
  expect(put.mock.calls.some(([value]) => value?.data?.content==='仍然持久化')).toBe(true);
});
it('R1 P2 空 drop 清理拖拽高亮，不留下遮罩',async()=>{
  mockChat();chat();await waitFor(()=>expect(composer()).toBeEnabled());
  const form=composer().closest('form')!;
  fireEvent.dragEnter(form,{dataTransfer:{types:['Files']}});
  expect(form.querySelector('.vision-drop')).not.toBeNull();
  fireEvent.drop(form,{dataTransfer:{files:[]}});
  expect(form.querySelector('.vision-drop')).toBeNull();
});
it('R1 P2 气泡原图解码失败温和回退',()=>{
  render(<MemoryRouter><TurnView {...turnProps} turn={turn(['old'])}/></MemoryRouter>);
  fireEvent.error(screen.getByRole('img',{name:'old.png'}));
  expect(screen.getByText('图片暂不可用')).toBeVisible();
});
it('R1 P2 独立脚本页有工作台标题和可用返回链接',async()=>{
  vi.stubGlobal('fetch',async()=>Response.json({experiment_script:'print(1)'}));
  render(<MemoryRouter initialEntries={['/research/t/experiments/a/script']}><ScriptReaderPage/></MemoryRouter>);
  expect(screen.getByRole('heading',{name:'实验脚本',level:1})).toBeVisible();
  expect(screen.getByRole('link',{name:'返回独立实验'})).toHaveAttribute('href','/research/t/experiments');
});
