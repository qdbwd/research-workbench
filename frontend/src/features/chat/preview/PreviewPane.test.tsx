import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { GenericPreview } from './GenericPreview';
import { filePreview, sourcePreview } from './spec';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([[404, '该文件或文档已被移动或删除'], [410, '过程缓存已过期']])('distinguishes HTTP %s from a retryable failure', async (status, title) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ detail: '请求失败' }, { status })));
  const spec = filePreview('/api/deliveries/file/download', '交付')!;
  render(<MemoryRouter><GenericPreview spec={spec} /></MemoryRouter>);
  expect(await screen.findByText(title)).toBeVisible();
  expect(screen.queryByRole('button', { name: '重试读取' })).not.toBeInTheDocument();
});

it('retries a transient response and supplies the download for an unpreviewable file', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ detail: '暂时不可用' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ name: '大文件', text: null, reason: '文件超过 2 MiB' }));
  vi.stubGlobal('fetch', fetch);
  const spec = filePreview('/api/deliveries/file/download', '交付')!;
  render(<MemoryRouter><GenericPreview spec={spec} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '重试读取' }));
  expect(await screen.findByText('文件超过 2 MiB')).toBeVisible();
  expect(screen.getByRole('link', { name: '下载文件' })).toHaveAttribute('href', '/api/deliveries/file/download');
});

it('keeps the soft-deleted source state and skips the body endpoint', async () => {
  const fetch = vi.fn(async () => Response.json({ deleted: true, version_id: 'v1' }));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><GenericPreview spec={sourcePreview('doc', '材料', '/sources/doc', 'v1')} /></MemoryRouter>);
  expect(await screen.findByText('材料已从材料库移除')).toBeVisible();
  expect(fetch).toHaveBeenCalledOnce();
});
