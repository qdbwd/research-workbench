import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { GenericPreview } from './GenericPreview';
import { PreviewPane } from './PreviewPane';
import { PreviewResource } from './PreviewResource';
import { filePreview, knowledgePreview, sourcePreview } from './spec';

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
  expect(await screen.findByText('原资料已从材料库移除')).toBeVisible();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([
  ['source', '原资料已从材料库移除', sourcePreview('doc', '材料', '/sources/doc', 'v1').endpoint, 'http500'],
  ['source', '原资料已从材料库移除', sourcePreview('doc', '材料', '/sources/doc', 'v1').endpoint, 'network'],
  ['knowledge', '这篇知识文档已删除', knowledgePreview('doc', '文章').endpoint, 'http500'],
  ['knowledge', '这篇知识文档已删除', knowledgePreview('doc', '文章').endpoint, 'network'],
] as const)('renders retryable failure instead of deleted banner for %s on %s', async (asset, deletedTitle, endpoint, mode) => {
  const fetch = vi.fn(async () => {
    if (mode === 'network') throw new TypeError('network down');
    return Response.json({ detail: '服务异常' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <MemoryRouter>
      <PreviewResource asset={asset} endpoint={endpoint}>
        {() => <div>loaded</div>}
      </PreviewResource>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('button', { name: '重试读取' })).toBeVisible();
  expect(screen.queryByText(deletedTitle)).not.toBeInTheDocument();
});

it('keeps tab focus ring on the outer pill container without splitting tab and close buttons', () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ deleted: true, version_id: 'v1' })));
  const tab = sourcePreview('doc', '测试资料', '/sources/doc', 'v1');
  render(
    <MemoryRouter>
      <PreviewPane
        tabs={[tab]}
        active={tab}
        narrow
        activate={vi.fn()}
        close={vi.fn()}
        collapse={vi.fn()}
      />
    </MemoryRouter>,
  );
  const tabButton = screen.getByRole('tab', { name: '测试资料' });
  const closeButton = screen.getByRole('button', { name: '关闭 测试资料' });
  const pill = tabButton.parentElement;
  expect(pill).toHaveClass('has-[:focus-visible]:outline-2');
  expect(tabButton).toHaveClass('border-0', 'bg-transparent', 'focus-visible:outline-none', 'cursor-pointer');
  expect(closeButton).toHaveClass('border-0', 'bg-transparent', 'focus-visible:outline-none', 'cursor-pointer');
});
