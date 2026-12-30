import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, it, vi, expect } from 'vitest';
import { WorkspaceFilePage } from './WorkspaceFilePage';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each(['a.md', 'a.png'])('工作区预览 %s 可返回来源', async (name) => {
  vi.stubGlobal('fetch', async () => Response.json({ name, text: '示例' }));
  render(
    <MemoryRouter initialEntries={['/files?path=' + name]}>
      <WorkspaceFilePage />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('link', { name: '返回材料与来源' })).toHaveAttribute(
    'href',
    '/sources',
  );
  expect(screen.getByText('工作区文件')).toBeVisible();
});

it('交付文件直链显示已交付眉标、来源返回入口及可触控的原件下载', async () => {
  const fetcher = vi.fn(async () => Response.json({ name: '交付报告', text: '报告正文' }));
  vi.stubGlobal('fetch', fetcher);
  render(
    <MemoryRouter initialEntries={['/deliveries/d-1']}>
      <Routes><Route path="/deliveries/:deliveryId" element={<WorkspaceFilePage />} /></Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('已交付文件')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回材料与来源' })).toHaveAttribute('href', '/sources');
  expect(screen.getByRole('link', { name: '下载文件' })).toHaveAttribute('href', '/api/deliveries/d-1/download');
  expect(screen.getByRole('link', { name: '下载文件' })).toHaveClass('max-md:min-h-9');
});
