import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { existsSync, readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { CompanionBridgeMount } from '../../app/CompanionBridgeMount';
import { ConversationDirectory } from './ConversationDirectory';
import { usePreviewTabs } from './preview/usePreviewTabs';
import { createMemoryRouter, RouterProvider, Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider } from '../../app/AuthProvider';
import { unauthorized } from '../../shared/auth/auth';
import { LayoutContext, useWorkspaceLayout } from '../../shared/ui/layoutPreferences';
import { DIRECTORY_REFRESH_EVENT, notifyConversationDirectory, WorkspaceContext } from '../../shared/state/workspace';
import { isValidCompanionMessage, isValidHostMessage, safeBridgePath, validCompanionTarget, parseCompanionWindowName } from '../../shared/companion/bridge';
import { CompanionFrame } from './preview/CompanionFrame';
import { companionTab, filePreview } from './preview/spec';
import { ChatPage } from './ChatPage';
import { testSnapshot } from './thread/testSnapshot';

const task = { id: 'alpha', title: '对照任务', status: 'open', home_conversation_id: 'a',
  main_branch_id: 'main-id', conversation_branch_id: 'main-id', control_version: 1,
  head: { id: 'v1', number: 1, state: { phase: 'validation', brief: { goal: '对照任务' } } },
  current_topic: { id: 'one', question: '地图问题' } };
beforeEach(() => {
  const namespace = crypto.randomUUID();
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/auth/session') return Response.json({ auth_enabled: true, authenticated: true });
    if (url === '/api/client-state') return Response.json({ namespace, contract_version: 1 });
    if (url.includes('/snapshot')) return Response.json(testSnapshot(url.split('/')[3]));
    if (url.endsWith('/research-task')) return Response.json(url.includes('/a/') ? task : null);
    if (url.includes('/map?')) return Response.json({ nodes: [task.current_topic] });
    if (url.includes('/model-capabilities')) return Response.json({ levels: ['low'], default_level: 'low' });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.name = ''; });

function Shell() {
  const layout = useWorkspaceLayout();
  const { pathname, search, hash } = useLocation();
  return <LayoutContext.Provider value={layout}>
    <output>{pathname + search + hash}</output>
    <Link to="/chat/b">切换</Link>
    <Routes>
      <Route path="/chat/:conversationId" element={<ChatPage />} />
      <Route path="*" element={<span>已离开</span>} />
    </Routes>
  </LayoutContext.Provider>;
}
async function start(refresh = vi.fn()) {
  render(<MemoryRouter initialEntries={['/chat/a?keep=1']}>
    <WorkspaceContext.Provider value={{ version: 0, refresh }}><Shell /></WorkspaceContext.Provider>
  </MemoryRouter>);
  await screen.findByText('对照任务');
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
function open() {
  fireEvent.click(button(/当前议题/));
  const frame = document.querySelector('iframe')!;
  expect(frame).toBeInTheDocument();
  return frame;
}
function emit(frame: HTMLIFrameElement, payload: object, origin = location.origin, source = frame.contentWindow) {
  const token = frame.name.split(':').at(-1);
  act(() => { window.dispatchEvent(new MessageEvent('message', { origin, source, data: {
    channel: 'rw-companion-v1', tabId: 'companion:research', token, ...payload,
  } })); });
}
const map = '/research/alpha?tab=map&branch=main-id&node=one';
const ready = (frame: HTMLIFrameElement) => emit(frame, { type: 'ready', path: map });

it('C01 任务标题直达简报，无旧遮盖层，保留分支和更多操作', async () => {
  await start();
  expect(screen.queryByText('研发面板')).toBeNull();
  fireEvent.click(button(/^在右侧查看研发任务/));
  expect(document.querySelector('iframe')?.src).toContain('/research/alpha?tab=brief&branch=main-id');
  expect(document.querySelector('.workspace-tabs')).toBeNull();
  expect(button(/切换写入分支/)).toBeEnabled();
  expect(button('更多研发操作')).toBeEnabled();
  expect(existsSync('src/features/research/ResearchChatPane.tsx')).toBe(false);
});
it('C02 C03 工作台目录有置顶任务、四个快捷键、三个复用槽和筛选', async () => {
  await start();
  const toggle = button('切换右侧工作台');
  fireEvent.click(toggle);
  expect(screen.getByText('当前会话研发任务')).toBeVisible();
  for (const name of ['研究地图','简报与方法','独立实验','研发成果']) expect(button(name)).toBeEnabled();
  expect(screen.getByLabelText('筛选资料')).toBeVisible();
  for (const name of [/^研发工作台/, /^知识库/, /^材料与来源/]) {
    fireEvent.click(button(name));
    fireEvent.click(button('目录'));
  }
  expect([...document.querySelectorAll('iframe')].map(el => el.getAttribute('src'))).toEqual(['/research','/knowledge','/sources']);
  expect(toggle).toHaveTextContent('工作台3');
});
it('C04 同会话追问保留原参数，在左边聚焦并保活右侧', async () => {
  await start();
  const frame = open();
  ready(frame);
  emit(frame, { type: 'chat-route', conversationId: 'a', search: '?followup_node=one&followup_intent=experiment&followup_revision=v1', hash: '' });
  expect(await screen.findByText(/针对节点《地图问题》/)).toBeVisible();
  expect(screen.getByText(/keep=1&followup_node=one.*followup_revision=v1/)).toBeVisible();
  await waitFor(() => expect(screen.getByLabelText('发送给研发助手的消息')).toHaveFocus());
  expect(frame).toBeVisible();
});
it.each(['/', '/?draft=new', '/chat/b?q=1#here'])('C05 仅外层切换 %s', async path => {
  await start();
  const frame = open();
  ready(frame);
  emit(frame, path.startsWith('/chat') ? { type: 'chat-route', conversationId: 'b', search: '?q=1', hash: '#here' } : { type: 'navigate-top', to: path });
  expect(await screen.findByText(path)).toBeVisible();
  expect(frame).not.toBeInTheDocument();
});
it('C06 C07 转发预览并复用同一标签，切回保活，关闭释放', async () => {
  await start();
  const frame = open();
  ready(frame);
  for (const line of [1, 2]) emit(frame, { type:'open-preview', href:'/files?path=demo.py#L' + line, label:'demo.py' });
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  expect(frame.parentElement).toHaveAttribute('hidden');
  fireEvent.click(screen.getByRole('tab', { name: /研发工作台/ }));
  expect(document.querySelector('iframe')).toBe(frame);
  expect(frame).toBeVisible();
  fireEvent.click(button(/关闭 研发工作台/));
  expect(frame).not.toBeInTheDocument();
});
it('C07 C08 就绪前只发最后一次导航，子路由回报更新全屏链接', async () => {
  await start();
  const frame = open();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  fireEvent.click(button(/当前议题/));
  fireEvent.click(button(/^在右侧查看研发任务/));
  expect(post).not.toHaveBeenCalled();
  ready(frame);
  await waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({ type:'navigate', to:'/research/alpha?tab=brief&branch=main-id' }), location.origin));
  expect(post).toHaveBeenCalledTimes(1);
  emit(frame, { type:'route-changed', path:map + '#details' });
  expect(screen.getByRole('link', { name:'全屏打开' })).toHaveAttribute('href', map + '#details');
  expect(frame.getAttribute('src')).toBe(map);
  expect(document.querySelectorAll('iframe')).toHaveLength(1);
});
it('C09 右侧变更回传一次并触发刷新，刷新不循环', async () => {
  const refresh = vi.fn();
  await start(refresh);
  const frame = open();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  ready(frame);
  emit(frame, { type:'workspace-changed' });
  expect(refresh).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({type:'refresh'}), location.origin));
});
it('C10 切会话清除旧业务帧与私有预览', async () => {
  await start();
  const frame = open();
  ready(frame);
  emit(frame, { type:'open-preview', href:'/sources/secret', label:'私有' });
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  fireEvent.click(screen.getByText('切换'));
  expect(await screen.findByText('/chat/b')).toBeVisible();
  expect(document.querySelector('iframe')).toBeNull();
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByText('当前会话研发任务')).toBeNull();
});
it('C11 伴生窗口会话过期通知父窗，绝不导航到内层登录', async () => {
  const postMessage = vi.fn();
  vi.stubGlobal('parent', { location, postMessage });
  vi.stubGlobal('top', window.parent);
  window.name = 'rw-companion:companion:research:' + crypto.randomUUID();
  render(<MemoryRouter initialEntries={['/research']}><Routes><Route element={<AuthProvider />}>
    <Route path="/research" element={<span>业务</span>} />
    <Route path="/login" element={<span>框内登录</span>} />
  </Route></Routes></MemoryRouter>);
  await screen.findByText('业务');
  act(() => { window.dispatchEvent(new Event(unauthorized)); });
  await waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({type:'unauthorized'}), location.origin));
  expect(screen.queryByText('框内登录')).toBeNull();
});
it('C12 拒绝错误来源、通道、令牌、标签、路径和非法会话', async () => {
  await start();
  const frame = open();
  ready(frame);
  const evil = { type:'navigate-top', to:'/system' };
  emit(frame, evil, 'https://evil.com');
  emit(frame, evil, location.origin, window);
  for (const extra of [{ channel:'fake' },{ token:'x' },{ tabId:'companion:knowledge' }]) emit(frame,{ ...evil, ...extra });
  for (const to of ['https://evil.com','//evil.com','javascript:alert(1)','/\\evil','/path%0a','/a\t']) {
    emit(frame, { ...evil, to });
    emit(frame, { type:'open-preview', href:to, label:'非法' });
    emit(frame, { type:'route-changed', path:to });
    emit(frame, { type:'chat-route', conversationId:to, search:'', hash:'' });
  }
  expect(screen.getByText('/chat/a?keep=1')).toBeVisible();
  expect(screen.getAllByRole('tab')).toHaveLength(1);
  expect(screen.getByRole('link', {name:'全屏打开'})).toHaveAttribute('href', map);
});
it('C13 拖拽分隔柄禁用子文档指针命中，松手恢复', async () => {
  await start();
  const frame = open();
  ready(frame);
  const handle = screen.getByRole('separator', { name:/右侧/ });
  Object.assign(handle, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  fireEvent.pointerDown(handle, { button:0, pointerId:1, clientX:950 });
  expect(frame).toHaveClass('pointer-events-none');
  fireEvent.pointerUp(handle, { pointerId:1 });
  expect(frame).not.toHaveClass('pointer-events-none');
});
it('C14 生产入口声明同源帧保护', () => {
  expect(readFileSync('nginx.conf','utf8')).toContain('add_header X-Frame-Options SAMEORIGIN always;');
});

it('C07 目录保留已有资料查看器的名称和返回入口', async () => {
  await start();
  ready(open());
  fireEvent.click(button('目录'));
  expect(screen.getByRole('region', { name: '资料查看器' })).toContainElement(button('返回已打开标签 (1)'));
  fireEvent.click(button('返回已打开标签 (1)'));
  expect(screen.getByRole('tab')).toBeVisible();
});
it('C09 一次实验事件仅转发一次，后续版本刷新不重播', () => {
  const spec = companionTab('research', map, '研发工作台');
  const actions = { catalog: vi.fn(), escape: vi.fn(), onChatRoute: vi.fn(), onRouteChanged: vi.fn(),
    onNavigateTop: vi.fn(), onOpenPreview: vi.fn() };
  const view = (version: string, experimentEvent?: Record<string, unknown>) =>
    <CompanionFrame spec={spec} active actions={{ ...actions, refreshSignal: { version, experimentEvent } }} />;
  const { rerender } = render(view('1'));
  const frame = document.querySelector('iframe')!;
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  ready(frame);
  const event = { experiment_id: 'old' };
  rerender(view('2', event));
  rerender(view('3', event));
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls.map(([msg]) => msg.experimentEvent)).toEqual([event, undefined]);
});
it('C06 实验产物入口只限伴生桥接，不放宽普通正文链接', () => {
  expect(filePreview('/api/research-tasks/a/experiments/b/artifacts/example.png', '结果')).toBeUndefined();
});
it('C11 C12 加载失败重试换令牌，拒绝旧令牌 401 并向外层传递有效 401', async () => {
  await start();
  const frame = open();
  const token = frame.name.split(':').at(-1);
  fireEvent.error(frame);
  fireEvent.click(button('重试加载'));
  const next = document.querySelector('iframe')!;
  expect(next.name).not.toBe(frame.name);
  ready(next);
  const expired = vi.fn();
  window.addEventListener(unauthorized, expired, { once: true });
  emit(next, { type: 'unauthorized', token });
  expect(expired).not.toHaveBeenCalled();
  emit(next, { type: 'unauthorized' });
  expect(expired).toHaveBeenCalledTimes(1);
});
it('C12 父窗消息同时校验身份、来源、路径和负载', () => {
  const tabId = 'companion:research', token = crypto.randomUUID();
  expect(parseCompanionWindowName('rw-companion:' + tabId + ':' + token)).toEqual({ tabId, token });
  expect(parseCompanionWindowName('rw-companion:companion:chat:' + token)).toBeNull();
  const valid = (data: object, source: Window | null = window.parent, origin = location.origin) =>
    isValidHostMessage(new MessageEvent('message', { source, origin, data: {
      channel: 'rw-companion-v1', tabId, token, type: 'navigate', to: map, ...data,
    } }), tabId, token);
  expect(valid({})).toBe(true);
  expect(valid({ type: 'refresh' })).toBe(true);
  expect(valid({}, null)).toBe(false);
  expect(valid({}, window.parent, 'https://evil.com')).toBe(false);
  for (const bad of [{ token: '' }, { channel: '' }, { tabId: '' }, { replace: 1 }, { type: 'open-preview' }])
    expect(valid(bad)).toBe(false);
  for (const to of ['/login', '/chat/b', '/researchX', '/research/%0a', '//evil.com', 'javascript:alert(1)', 'https://evil.com'])
    expect(valid({ to })).toBe(false);
});

// jsdom 不加载真实子文档。先挂载子路由捕获它实际发送的消息，再交给外层 iframe 验证。
function mountChild(initial = map) {
  const parent = window.parent, top = window.top;
  const postMessage = vi.fn();
  vi.stubGlobal('parent', { location, postMessage });
  vi.stubGlobal('top', window.parent);
  window.name = 'rw-companion:companion:research:r1';
  function Tools() {
    const tabs = usePreviewTabs('series-1');
    return <>
      <button onClick={e => tabs.openSpec({ kind: 'experiment_verifier', id: 'verifier:series-1',
        endpoint: '/api/research-tasks/alpha/experiment-series/series-1', label: '裁判源码', fullUrl: '' }, e.currentTarget)}>展开裁判</button>
      <button onClick={e => tabs.openFile('/files?path=docs/架构设计.md#L10', '架构设计', e.currentTarget)}>中文文件</button>
      <Link to="/memories?q=测试">打开记忆</Link>
      <Link to="/chat/a?followup_node=主题#中文">回到会话</Link>
    </>;
  }
  const router = createMemoryRouter([{ path: '/', element: <CompanionBridgeMount workspace={{version:0, refresh:vi.fn()}} />,
    children: [{ path: '*', element: <Tools /> }] }], { initialEntries:[initial] });
  const view = render(<RouterProvider router={router} />);
  return {
    message: (type: string) => postMessage.mock.calls.find(([msg]) => msg.type === type)?.[0],
    close() {
      view.unmount();
      router.dispose();
      window.name = '';
      vi.stubGlobal('parent', parent);
      vi.stubGlobal('top', top);
    },
  };
}

it('P1-1 中文路径、查询和锚点从内层规范化发送，外层仍能打开对应行', async () => {
  const child = mountChild('/knowledge/设计?主题=测试#索引');
  const path = encodeURI('/knowledge/设计?主题=测试#索引');
  expect(child.message('ready')?.path).toBe(path);
  expect(child.message('route-changed')?.path).toBe(path);
  fireEvent.click(screen.getByRole('link', {name:'打开记忆'}));
  expect(child.message('navigate-top')?.to).toBe(encodeURI('/memories?q=测试'));
  fireEvent.click(screen.getByRole('link', {name:'回到会话'}));
  expect(child.message('chat-route')).toMatchObject({conversationId:'a', search:encodeURI('?followup_node=主题'), hash:encodeURI('#中文')});
  fireEvent.click(button('中文文件'));
  const msg = child.message('open-preview');
  expect(msg.href).toBe(encodeURI('/files?path=docs/架构设计.md#L10'));
  child.close();
  await start();
  const frame = open();
  ready(frame);
  emit(frame, {type:msg.type, href:msg.href, label:msg.label});
  expect(screen.getByRole('tab', {name:'架构设计'})).toBeVisible();
  expect(screen.getByRole('link', {name:'全屏打开'})).toHaveAttribute('href', '/files?path=' + encodeURIComponent('docs/架构设计.md') + '#L10');
});
it('P1-1 双向允许中文，拒绝穿越、外站、登录子路径和框内聊天', () => {
  const tabId = 'companion:research', token = 'r1';
  const event = (payload: object) => new MessageEvent('message', {origin: location.origin, source: window,
    data:{channel:'rw-companion-v1',tabId,token,...payload}});
  const valid = (payload: object) => isValidCompanionMessage(event(payload), window, tabId, token);
  const path = '/knowledge/架构设计#索引';
  expect(isValidHostMessage(event({type:'navigate', to:path}), tabId, token)).toBe(true);
  for (const type of ['ready','route-changed']) expect(valid({type,path})).toBe(true);
  expect(valid({type:'navigate-top',to:'/memories?q=测试'})).toBe(true);
  expect(valid({type:'open-preview',href:'/files?path=docs/架构设计.md#L10',label:'架构'})).toBe(true);
  for (const to of [null, 7, '', 'path', '//evil.com', '/\\evil.com', 'javascript:x', '/a b', '/a\t', '/\u0000',
    '/a%0a','/a%1f','/a%7F','/a://b','/research/./a','/research/../a','/research/%2e%2E/a','/research/.%2e',
    '/%2Fevil.com','/a%5cb','/login','/login/next','/%6Cogin/next','/bad%']) {
    expect(safeBridgePath(to), String(to)).toBe(false);
    expect(valid({type:'navigate-top',to})).toBe(false);
    expect(isValidHostMessage(event({type:'navigate',to}),tabId,token)).toBe(false);
  }
  expect(validCompanionTarget('/chat/x')).toBe(false);
  expect(valid({type:'navigate-top',to:'/chat/x'})).toBe(false);
  expect(valid({type:'open-preview',href:'/chat/x',label:'聊天'})).toBe(false);
  expect(valid({type:'route-changed',path:'/chat/x'})).toBe(false);
});
it('P1-2 伴生 usePreviewTabs 发出裁判阅读路径，外层打开评测裁判源码标签', async () => {
  const child = mountChild();
  fireEvent.click(button('展开裁判'));
  const msg = child.message('open-preview');
  child.close();
  expect(msg.href).toBe('/research/alpha/experiment-series/series-1/verifier');
  await start();
  const frame = open();
  ready(frame);
  emit(frame, {type:msg.type, href:msg.href, label:msg.label});
  expect(screen.getByRole('tab', {name:'裁判源码'})).toHaveAttribute('aria-selected','true');
  expect(screen.getByText('评测裁判源码')).toBeVisible();
  expect(screen.getByRole('link',{name:'全屏打开'})).toHaveAttribute('href',msg.href);
});

function UpdatingWorkspace({ directory = false }: {directory?: boolean}) {
  const [version, setVersion] = useState(0);
  return <MemoryRouter initialEntries={['/chat/a']}>
    <WorkspaceContext.Provider value={{version, refresh: () => setVersion(n => n + 1)}}>
      {directory && <ConversationDirectory />}<Shell />
    </WorkspaceContext.Provider>
  </MemoryRouter>;
}
it('P1-3 伴生材料增删后重新请求当前会话材料并更新目录', async () => {
  const fallback = window.fetch;
  let reads = 0;
  let items = [{id:'m1',title:'旧材料'}];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/sources?conversation_id=a') { reads++; return Response.json(items); }
    return fallback(url);
  });
  render(<UpdatingWorkspace />);
  await screen.findByText('对照任务');
  const frame = open();
  ready(frame);
  fireEvent.click(button('目录'));
  expect(await screen.findByText('旧材料')).toBeVisible();
  const before = reads;
  items = [{id:'m2',title:'新增材料'}];
  emit(frame, {type:'workspace-changed'});
  await waitFor(() => expect(reads).toBeGreaterThan(before));
  expect(await screen.findByText('新增材料')).toBeVisible();
  expect(screen.queryByText('旧材料')).toBeNull();
});
it('P1-4 子窗目录事件回传外层并展开项目，显示新分支会话', async () => {
  const child = mountChild();
  const directory = { conversationId:'new-conv', projectId:'r1-project' };
  act(() => notifyConversationDirectory(directory));
  const msg = child.message('workspace-changed');
  child.close();
  expect(msg?.directory).toEqual(directory);
  const fallback = window.fetch;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/conversation-projects') return Response.json({items:[{id:'r1-project',name:'评测项目',conversation_count:1}]});
    if (url.startsWith('/api/conversations/page') && url.includes('project=r1-project'))
      return Response.json({items:[{id:'new-conv', title:'新分支研发会话', project_id:'r1-project', updated_at:'2026-12-18T00:00:00Z'}], next_cursor:null});
    return fallback(url);
  });
  render(<UpdatingWorkspace directory />);
  await screen.findByText('对照任务');
  await screen.findByText('评测项目');
  const frame = open();
  ready(frame);
  const received = vi.fn();
  window.addEventListener(DIRECTORY_REFRESH_EVENT, received, {once:true});
  emit(frame, {type:msg.type, directory:msg.directory});
  expect(received).toHaveBeenCalledWith(expect.objectContaining({detail:directory}));
  expect(await screen.findByText('新分支研发会话')).toBeVisible();
});
it('P1-4 非法目录详情不得触发外层刷新', async () => {
  const refresh = vi.fn();
  await start(refresh);
  const frame = open();
  ready(frame);
  for (const directory of [null, [], 'bad', {projectId:''}, {conversationId:'x/y'}, {projectId:123}, {conversationId:'x'.repeat(300)}])
    emit(frame,{type:'workspace-changed', directory});
  expect(refresh).not.toHaveBeenCalled();
});
it('P2-5 失败槽位收到新导航自动换令牌恢复', async () => {
  await start();
  const frame = open();
  // 未就绪前排队的旧请求不能在失败时触发自动重载。
  fireEvent.click(button(/当前议题/));
  fireEvent.error(frame);
  expect(button('重试加载')).toBeVisible();
  fireEvent.click(button(/^在右侧查看研发任务/));
  const next = document.querySelector('iframe')!;
  expect(next.name).not.toBe(frame.name);
  expect(next.getAttribute('src')).toContain('tab=brief');
  expect(screen.getByRole('status',{name:'正在加载工作台'})).toBeVisible();
});
it('P2-6 离开绑定任务不沿用任务标题，返回时恢复', async () => {
  await start();
  const frame = open();
  ready(frame);
  emit(frame, {type:'route-changed',path:'/research/alpha-other?tab=map'});
  expect(screen.getByRole('tab')).toHaveTextContent(/^研发工作台$/);
  emit(frame, {type:'route-changed',path:map});
  expect(screen.getByRole('tab')).toHaveTextContent('研发工作台 · 对照任务');
});
