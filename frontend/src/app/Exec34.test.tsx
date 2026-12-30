import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom';
import { computeEffectiveWidths, lockOppositeCompressedPreference, layoutKey, readPreferences } from '../shared/ui/layoutPreferences';
import { PreviewSplit, usePreviewTabs } from '../features/chat/preview/usePreviewTabs';
import { ChatPage } from '../features/chat/ChatPage';
import { testSnapshot, testTurn } from '../features/chat/thread/testSnapshot';
import App from './App';

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const prefs = { sidebarCollapsed: false, preferredSidebarWidth: 256, preferredPreviewWidth: 950 };

beforeEach(() => {
  const namespace = crypto.randomUUID();
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('fetch', async (url: string) => {
    if(url==='/api/auth/session') return Response.json({auth_enabled:false, authenticated:true, username:null, session_expires_at:null});
    if (url === '/api/client-state') return Response.json({ namespace, contract_version: 1 });
    if (url === '/api/model-capabilities') return Response.json({ levels: ['low', 'high'], default_level: 'low', can_disable: true });
    if (url.includes('/snapshot')) return Response.json(testSnapshot(url.split('/')[3], { turns: [testTurn({
      id: 'answer', items: [{ id: 'reply', kind: 'assistant_text', message_id: 'reply',
        content: '[说明](/knowledge/doc) [引用](/sources/ref) [快照](/api/web-snapshots/s) [重复](/sources/ref)' }],
    })] }));
    if (url.startsWith('/api/sources?')) return Response.json([{ id: 'ref', title: '重复材料' }, { id: 'x', title: '原始材料' }]);
    if (url.includes('/api/web-snapshots/')) return Response.json({ content: '快照正文' });
    return Response.json(url.includes('/page') ? { items: [], next_cursor: null } : []);
  });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it('A1 preserves preferences across desktop, overlay and mobile sizes', () => {
  const huge = Object.freeze({ ...prefs, preferredPreviewWidth: 5000, preferredSidebarWidth: 5000 });
  expect(computeEffectiveWidths(2560, false, true, huge).right).toBe(2180);
  for (const width of [2560, 1440, 1024, 900, 390]) {
    const { left, right } = computeEffectiveWidths(width, width >= 768, width >= 1024, huge);
    expect(left).toBe(width < 768 ? 0 : width - 380 - (width >= 1024 ? 320 : 0));
    expect(right).toBe(width >= 1024 ? 320 : 0);
    expect(width - left - right).toBeGreaterThanOrEqual(380);
  }
  expect(computeEffectiveWidths(1440, true, true, { ...prefs, preferredSidebarWidth: 0 }).left).toBe(200);
});

it('A2 locks only the compressed opposite preference on deliberate resize', () => {
  const widths = computeEffectiveWidths(1440, true, true, prefs);
  expect(widths).toMatchObject({ left: 256, right: 804 });
  const locked = lockOppositeCompressedPreference('left', prefs, widths);
  const shrunk = computeEffectiveWidths(1440, true, true, { ...locked, preferredSidebarWidth: 200 });
  expect(shrunk).toMatchObject({ left: 200, right: 804, leftMaxDynamic: 256 });
  expect(1440 - shrunk.left - shrunk.right).toBe(436);
  expect(computeEffectiveWidths(1440, true, true, locked)).toEqual(widths);
  expect(prefs.preferredPreviewWidth).toBe(950);
});

it('A3 handles pointer capture, dynamic ARIA limits, step keys and reset', async () => {
  render(<App />);
  const left = await screen.findByRole('separator', { name: /左侧/ });
  Object.assign(left, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  fireEvent.pointerDown(left, { button: 0, pointerId: 1, clientX: 256 });
  fireEvent.pointerMove(left, { pointerId: 1, clientX: 376 });
  expect(left).toHaveTextContent('376px');
  fireEvent.pointerUp(left, { pointerId: 1 });
  expect(left.releasePointerCapture).toHaveBeenCalledWith(1);
  fireEvent.doubleClick(left);
  expect(left).toHaveAttribute('aria-valuenow', '256');
  fireEvent.keyDown(left, { key: 'ArrowLeft' });
  expect(left).toHaveAttribute('aria-valuenow', '240');
  fireEvent.keyDown(left, { key: 'ArrowRight', shiftKey: true });
  expect(left).toHaveAttribute('aria-valuenow', '288');
  expect(left).toHaveAttribute('aria-valuemax', '1060');
  fireEvent.click(button('切换右侧工作台'));
  expect(left).toHaveAttribute('aria-valuemax', '600');
  const right = screen.getByRole('separator', { name: /右侧/ });
  expect(right).toHaveAttribute('aria-valuemax', '772');
  fireEvent.keyDown(right, { key: 'ArrowLeft' });
  expect(right).toHaveAttribute('aria-valuenow', '476');
  fireEvent.keyDown(right, { key: '0' });
  expect(right).toHaveAttribute('aria-valuenow', '460');
});

it('A4 restores safe defaults and transfers focus with persisted collapse', async () => {
  for (const value of ['{', 'null', '{"preferredSidebarWidth":1e999,"preferredPreviewWidth":"400"}']) {
    localStorage.setItem(layoutKey, value);
    expect(readPreferences()).toEqual({ ...prefs, preferredPreviewWidth: 460 });
  }
  render(<App />);
  fireEvent.click(await screen.findByLabelText('收起左侧导航栏'));
  expect(document.querySelector('.sidebar')).toHaveAttribute('inert');
  expect(button('展开左侧导航栏')).toHaveFocus();
  expect(readPreferences().sidebarCollapsed).toBe(true);
  fireEvent.click(button('展开左侧导航栏'));
  expect(button('收起左侧导航栏')).toHaveFocus();
  expect(readPreferences().sidebarCollapsed).toBe(false);
});

it('A5 single persistent toggle, grouped deduplicated catalogue, IME, tabs and conversation reset', async () => {
  render(<MemoryRouter initialEntries={['/chat/a']}><Link to="/chat/b">切换</Link>
    <Routes><Route path="/chat/:conversationId" element={<ChatPage />} /></Routes></MemoryRouter>);
  await screen.findByText('测试会话');
  fireEvent.click(button('切换右侧工作台'));
  expect(await screen.findByText('当前对话窗口提到的资料')).toBeVisible();
  expect(await screen.findByText('当前可用材料')).toBeVisible();
  expect(screen.queryByText('重复材料')).toBeNull();
  expect(screen.queryByRole('tablist', { name: '打开的工作台与资料' })).toBeNull();
  const input = screen.getByLabelText('筛选资料');
  input.focus();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: 'kuai' } });
  expect(button(/原始材料/)).toBeVisible();
  fireEvent.change(input, { target: { value: '快照' } });
  fireEvent.compositionEnd(input);
  expect(input).toHaveFocus();
  expect(screen.queryByRole('button', { name: /原始材料/ })).toBeNull();
  fireEvent.click(button(/快照/));
  expect(screen.getByRole('tab', { name: '快照' })).toBeVisible();
  fireEvent.click(button('目录'));
  fireEvent.click(button(/返回已打开标签/));
  fireEvent.click(button('切换右侧工作台'));
  expect(screen.queryByText(/展开预览/)).toBeNull();
  fireEvent.click(screen.getByText('切换'));
  fireEvent.click(button('切换右侧工作台'));
  expect(screen.getByLabelText('筛选资料')).toHaveValue('');
  expect(screen.queryByRole('tab')).toBeNull();
});

function Reader({ entity }: { entity: string }) {
  const preview = usePreviewTabs(entity);
  return <MemoryRouter><PreviewSplit preview={preview} backLabel="返回文章">
    {['甲', '乙'].map(id => <button key={id} onClick={event =>
      preview.openFile('/api/web-snapshots/' + id.length + (id === '甲' ? 'a' : 'b'), id, event.currentTarget)}>{id}</button>)}
  </PreviewSplit></MemoryRouter>;
}
it('A6 retains active tab on collapse, clears on close all, last close or entity change', async () => {
  const view = render(<Reader entity="1" />);
  fireEvent.click(button('甲'));
  fireEvent.click(button('乙'));
  fireEvent.click(button('收起右侧分栏'));
  const reopen = button('展开资料栏 (2)');
  await waitFor(() => expect(reopen).toHaveFocus());
  fireEvent.click(reopen);
  expect(screen.getByRole('tab', { name: '乙' })).toHaveFocus();
  fireEvent.click(button('收起右侧分栏'));
  fireEvent.click(button('关闭全部标签'));
  expect(screen.queryByText(/展开资料栏/)).toBeNull();
  fireEvent.click(button('甲'));
  fireEvent.click(button('关闭 甲'));
  expect(screen.queryByText(/展开资料栏/)).toBeNull();
  expect(screen.queryByRole('tab')).toBeNull();
  fireEvent.click(button('乙'));
  fireEvent.click(button('收起右侧分栏'));
  view.rerender(<Reader entity="2" />);
  expect(screen.queryByText(/展开资料栏/)).toBeNull();
});

it('A7 all five triggers are borderless with focus rings and a green mounted state', async () => {
  render(<MemoryRouter initialEntries={['/chat/a']}><Routes><Route path="/chat/:conversationId" element={<ChatPage />} /></Routes></MemoryRouter>);
  await screen.findByText('测试会话');
  for (const name of ['更多设置与材料', '挂载知识库', '执行权限', /^上下文 /, '模型与思考强度']) {
    expect(button(name)).toHaveClass('border-0', 'focus-visible:outline-[#b7d4c9]');
  }
  const mount = button('挂载知识库');
  await waitFor(() => expect(mount).toBeEnabled());
  fireEvent.click(mount);
  fireEvent.click(button(/一键挂载全库/));
  expect(mount).toHaveClass('bg-[#eaf3ef]', 'hover:bg-[#deece6]');
});

it('P1-1 uses matchMedia breakpoints so scrollbar-narrowed clientWidth does not desync desktop or overlay', async () => {
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  let fakeClientWidth = 750;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => fakeClientWidth });
  const stubMatchMedia = (desktop: boolean, narrow: boolean) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('760px') ? desktop : query.includes('64rem') ? narrow : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  };
  try {
    stubMatchMedia(true, false);
    vi.stubGlobal('innerWidth', 766);
    const first = render(<App />);
    expect(await screen.findByLabelText('收起左侧导航栏')).toBeVisible();
    expect(document.querySelector('.app-shell')).toHaveStyle({ '--sidebar-effective-width': '256px' });
    expect(document.querySelector('.sidebar')).not.toHaveAttribute('inert');
    first.unmount();

    fakeClientWidth = 1014;
    vi.stubGlobal('innerWidth', 1030);
    stubMatchMedia(true, false);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '切换右侧工作台' }));
    expect(document.querySelector('.app-shell')).toHaveStyle({ '--sidebar-effective-width': '256px' });
    expect(document.querySelector('.sidebar')).not.toHaveAttribute('inert');
    expect(screen.getByRole('separator', { name: /右侧/ })).toBeVisible();
  } finally {
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
});

it('P2 drag defers localStorage persistence until release, prevents pointerDown default and aligns ContextUsage/PreviewPane', async () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  render(<App />);
  const left = await screen.findByRole('separator', { name: /左侧/ });
  const release = vi.fn();
  Object.assign(left, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => false),
    releasePointerCapture: release,
  });
  await waitFor(() => expect(setItem).toHaveBeenCalled());
  setItem.mockClear();
  const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 256 });
  Object.defineProperty(down, 'pointerId', { value: 7 });
  fireEvent(left, down);
  expect(down.defaultPrevented).toBe(true);
  fireEvent.pointerMove(left, { pointerId: 7, clientX: 300 });
  fireEvent.pointerMove(left, { pointerId: 7, clientX: 340 });
  expect(setItem).not.toHaveBeenCalled();
  fireEvent.pointerUp(left, { pointerId: 7 });
  expect(release).not.toHaveBeenCalled();
  expect(setItem).toHaveBeenCalledTimes(1);
  expect(readPreferences().preferredSidebarWidth).toBe(340);

  fireEvent.doubleClick(left);
  expect(readPreferences().preferredSidebarWidth).toBe(256);
  fireEvent.keyDown(left, { key: 'ArrowRight' });
  expect(readPreferences().preferredSidebarWidth).toBe(272);

  const brandText = document.querySelector('.brand > div');
  expect(brandText).toHaveClass('min-w-0');
  expect(brandText?.querySelector('small')).toHaveClass('truncate');
  setItem.mockRestore();

  cleanup();
  render(<MemoryRouter initialEntries={['/chat/a']}><Routes><Route path="/chat/:conversationId" element={<ChatPage />} /></Routes></MemoryRouter>);
  await screen.findByText('测试会话');
  const ctx = button(/^上下文 /);
  expect(ctx).toHaveClass('h-8');
  expect(ctx).not.toHaveClass('button');

  cleanup();
  render(<Reader entity="9" />);
  fireEvent.click(button('甲'));
  expect(button('收起右侧分栏')).toHaveAttribute('title', '收起右侧分栏');
});

it('EXEC-63 R1 P1-5 未启用访问保护的移动导航无空页脚', async()=>{
  vi.stubGlobal('innerWidth',390);
  render(<App/>);
  fireEvent.click(await screen.findByRole('button',{name:'展开导航菜单'}));
  const drawer=screen.getByRole('dialog',{name:'导航菜单'});
  expect(drawer.querySelector('footer')).toBeNull();
});
it('EXEC-63 R1 P1-6 退出取消回到移动导航触发器',async()=>{
  vi.stubGlobal('innerWidth',390);
  const prior=window.fetch;
  vi.stubGlobal('fetch',(url:string,init?:RequestInit)=>url==='/api/auth/session'
    ? Promise.resolve(Response.json({auth_enabled:true,authenticated:true,username:'admin'}))
    : prior(url,init));
  render(<App/>);
  const opener=await screen.findByRole('button',{name:'展开导航菜单'});
  opener.focus();
  fireEvent.click(opener);
  const exit=screen.getByRole('button',{name:'退出'});exit.focus();fireEvent.click(exit);
  const confirm=screen.getByRole('dialog',{name:'确认退出登录？'});
  expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
  fireEvent.keyDown(confirm,{key:'Escape'});
  await waitFor(()=>expect(opener).toHaveFocus());
});
