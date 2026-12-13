import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Markdown } from '../../shared/ui/components';
import { filePreview } from '../chat/preview/spec';
import { ArticlePage } from './KnowledgePage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('intercepts only ordinary object clicks without probing', () => {
  const fetch = vi.fn(), open = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><Markdown text="[材料](/sources/a?version=b) [文章](/knowledge/c)" onOpenFile={open} /></MemoryRouter>);
  for (const link of screen.getAllByRole('link')) {
    expect(link).toHaveClass('inline-obj-link');
    expect(link.querySelector('svg')).toHaveAttribute('width', '13');
    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
      expect(fireEvent.click(link, { [modifier]: true })).toBe(true);
    }
    expect(fireEvent.click(link, { button: 1 })).toBe(true);
    expect(fireEvent.click(link)).toBe(false);
    expect(open).toHaveBeenLastCalledWith(link.getAttribute('href'), link.textContent, link);
  }
  expect(open).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
  expect(filePreview('/sources/a?version=b', '材料')?.endpoint).toBe('/api/sources/a?version_id=b');
  expect(filePreview('/knowledge/c?version=v', '文章')?.endpoint).toBe('/api/knowledge/c?version_id=v');
});

it('keeps nested article tabs during desktop edits and clears them on full navigation', async () => {
  const doc = {id: 'a', title: '正文', version: 1, version_id: 'v', tags: [], body: '[材料](/sources/s)',
    relations: [{target_id: 'c', label: '相关阅读项'}]};
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/versions') ? [doc] :
    url.endsWith('/sources/s') ? {title:'材料',status:'ready',body_format:'markdown',version_id:'v'} :
    url.endsWith('/content') ? {text:'[内部链接](/knowledge/c) 末尾'} :
    url.endsWith('/c') ? {...doc,id:'c',title:'下一篇',body:'目标全文'} : doc));
  render(<MemoryRouter initialEntries={['/knowledge/a']}><Routes>
    <Route path="/knowledge/:documentId" element={<ArticlePage />} />
  </Routes></MemoryRouter>);
  fireEvent.click(await screen.findByText('材料'));
  fireEvent.click(await screen.findByText('内部链接'));
  expect(await screen.findByText('目标全文')).toBeVisible();
  fireEvent.click(screen.getByText('相关阅读项'));
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button',{name:'编辑'}));
  expect(within(screen.getByRole('tabpanel')).getByText('目标全文')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'取消编辑'}));
  fireEvent.click(screen.getByText('打开整页'));
  expect(await screen.findByText('下一篇')).toBeVisible();
  expect(screen.queryByRole('tab')).toBeNull();
});

it('preserves query parameters and #hash fragments in sourcePreview fullUrl', () => {
  expect(filePreview('/sources/src-1?foo=1#sec', '材料')?.fullUrl).toBe('/sources/src-1?foo=1#sec');
  expect(filePreview('/sources/src-1?version=v2&foo=1#sec', '材料')?.fullUrl).toBe('/sources/src-1?version=v2&foo=1#sec');
  expect(filePreview('/sources/src-1?version=v2&foo=1#sec', '材料')?.endpoint).toBe('/api/sources/src-1?version_id=v2');
  expect(filePreview('/sources/src-1#sec', '材料')?.fullUrl).toBe('/sources/src-1#sec');
});

it('restores focus to the triggering link after closing narrow-screen preview overlay', async () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(width < 64rem)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  // 模拟真实浏览器对 inert 子树拦截 focus() 的规范行为（jsdom 未内置 inert 焦点拦截）。
  const originalFocus = HTMLElement.prototype.focus;
  const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
    if (this.closest('[inert]')) return;
    originalFocus.call(this, options);
  });
  const doc = { id: 'a', title: '正文', version: 1, version_id: 'v', tags: [], body: '[材料](/sources/s)', relations: [] };
  vi.stubGlobal('fetch', async (url: string) => Response.json(
    url.endsWith('/versions') ? [doc] :
    url.endsWith('/sources/s') ? { title: '材料', status: 'ready', body_format: 'markdown', version_id: 'v' } :
    url.endsWith('/content') ? { text: '材料正文' } : doc,
  ));
  try {
    render(<MemoryRouter initialEntries={['/knowledge/a']}><Routes>
      <Route path="/knowledge/:documentId" element={<ArticlePage />} />
    </Routes></MemoryRouter>);
    const link = await screen.findByRole('link', { name: '材料' });
    fireEvent.click(link);
    expect(await screen.findByText('材料正文')).toBeVisible();
    const primary = document.querySelector('.object-primary');
    expect(primary).toHaveAttribute('inert');
    // 关闭方式 1：点击返回按钮
    fireEvent.click(screen.getByRole('button', { name: /返回文章/ }));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(document.activeElement).toBe(link);

    // 关闭方式 2：按 Escape
    fireEvent.click(link);
    expect(await screen.findByText('材料正文')).toBeVisible();
    expect(document.querySelector('.object-primary')).toHaveAttribute('inert');
    fireEvent.keyDown(document, { key: 'Escape' });
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(document.activeElement).toBe(link);
  } finally {
    focusSpy.mockRestore();
  }
});

it('auto-collapses preview overlay when entering edit mode on narrow screen', async () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(width < 64rem)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  const doc = { id: 'a', title: '正文', version: 1, version_id: 'v', tags: [], body: '[材料](/sources/s)', relations: [] };
  vi.stubGlobal('fetch', async (url: string) => Response.json(
    url.endsWith('/versions') ? [doc] :
    url.endsWith('/sources/s') ? { title: '材料', status: 'ready', body_format: 'markdown', version_id: 'v' } :
    url.endsWith('/content') ? { text: '材料正文' } : doc,
  ));
  render(<MemoryRouter initialEntries={['/knowledge/a']}><Routes>
    <Route path="/knowledge/:documentId" element={<ArticlePage />} />
  </Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('link', { name: '材料' }));
  expect(await screen.findByText('材料正文')).toBeVisible();
  expect(screen.getByRole('region', { name: '资料查看器' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  expect(screen.queryByRole('region', { name: '资料查看器' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Markdown 正文')).toBeVisible();
});



