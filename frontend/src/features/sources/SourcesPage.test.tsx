// 历史引用打开被引用的完整版本，不再默认只展示读取片段。
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { SourcePage, SourcesPage } from './SourcesPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('offers original website and saved body separately without an HTML download', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const source = {
      id: 'web',
      title: '网页示例',
      kind: 'web',
      origin: 'https://example.org/docs',
      version: 1,
      version_id: 'web-v1',
      body_format: 'markdown',
      original_available: false,
      captured_at: '2026-10-19T08:00:00Z',
      status: 'ready',
      segments: [],
    };
    if (url === '/api/sources') return Response.json([source]);
    if (url === '/api/deliveries') return Response.json([]);
    if (url === '/api/asset-deletions') return Response.json([]);
    if (url === '/api/sources/web') return Response.json(source);
    if (url === '/api/source-versions/web-v1/content')
      return Response.json({
        text: '## 保存的标题\n\n```python\nprint("hello")\n```\n\n| 状态 | 含义 |\n| --- | --- |\n| ready | 完成 |',
        segments: [],
      });
    return Response.json({ detail: 'unexpected URL' }, { status: 404 });
  });
  render(
    <MemoryRouter initialEntries={['/sources']}>
      <Routes>
        <Route path="/sources" element={<SourcesPage />} />
        <Route path="/sources/:sourceId" element={<SourcePage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('link', { name: '打开原网页 ↗' })).toHaveAttribute(
    'href',
    'https://example.org/docs',
  );
  await userEvent.click(screen.getByRole('link', { name: '查看已保存正文' }));
  expect(await screen.findByRole('heading', { name: '保存的标题' })).toBeVisible();
  expect(screen.getByRole('table')).toHaveTextContent('完成');
  expect(screen.getByText('print("hello")')).toBeVisible();
  expect(screen.queryByRole('link', { name: '查看原件' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '原始网页' })).toHaveAttribute(
    'href',
    'https://example.org/docs',
  );
});

it('does not show stale source-version after navigation to a missing identity', async () => {
  const first = '/sources/source?version=old';
  const next = '/sources/source?version=missing';
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('missing'))
      return Response.json({ detail: '目标记录不存在' }, { status: 404 });
    return Response.json({
      id: 'old',
      title: '只能属于旧地址的内容',
      text: '旧材料',
      kind: 'text',
      version: 1,
      version_id: 'old',
      segments: [],
    });
  });
  render(
    <MemoryRouter initialEntries={[first]}>
      <Link to={next}>打开另一记录</Link>
      <Routes>
        <Route path="/sources/:sourceId" element={<SourcePage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('只能属于旧地址的内容')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('link', { name: '打开另一记录' }));
  expect(await screen.findByText('该文件或文档已被移动或删除')).toBeInTheDocument();
  expect(screen.queryByText('只能属于旧地址的内容')).not.toBeInTheDocument();
});

it('opens the full cited source version through direct navigation', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    const data: Record<string, unknown> = {
      '/api/sources/source?version_id=version-old': {
        id: 'source',
        title: '固定旧版本',
        kind: 'text',
        status: 'ready',
        version_id: 'version-old',
        version: 1,
        segments: [{ id: 'segment-old', position: 0, status: 'ready', start: 0, end: 8 }],
      },
      '/api/source-versions/version-old/content': {
        text: '仍然显示旧版本原文\n\n这里是片段以外的全文结尾。',
        segments: [],
      },
      '/api/sources/source': {
        id: 'source',
        title: '错误的最新版本',
        version_id: 'version-new',
        version: 2,
        segments: [],
      },
    };
    return new Response(JSON.stringify(data[input] ?? { detail: 'unexpected URL' }), {
      status: input in data ? 200 : 404,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  render(
    <MemoryRouter initialEntries={['/sources/source?version=version-old&segment=segment-old']}>
      <Routes>
        <Route path="/sources/:sourceId" element={<SourcePage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('仍然显示旧版本原文')).toBeVisible();
  expect(screen.getByText('这里是片段以外的全文结尾。')).toBeVisible();
  expect(screen.queryByText('错误的最新版本')).toBeNull();
  expect(screen.getByRole('link', { name: '查看原件' })).toHaveAttribute(
    'href',
    '/api/source-versions/version-old/original',
  );
});

it('F1: uploads Office files as Markdown and keeps the original Office download', async () => {
  const file = new File(['sample'], '材料报告.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const source = {
    id: 'office',
    version_id: 'office-v1',
    version: 1,
    title: file.name,
    kind: 'file',
    origin: null,
    mime_type: file.type,
    status: 'ready',
    body_format: 'markdown',
    original_available: true,
    segments: [],
  };
  const upload = vi.fn();
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/sources/upload' && options?.method === 'POST') {
      upload((options.body as FormData).get('file'));
      return Response.json(source, { status: 201 });
    }
    if (url === '/api/sources/office') return Response.json(source);
    if (url === '/api/source-versions/office-v1/content') {
      return Response.json({ text: '## 材料摘要\n\n| 项目 | 数量 |\n| --- | --- |\n| 验收 | 12 |', segments: [] });
    }
    if (['/api/sources', '/api/deliveries', '/api/asset-deletions'].includes(url)) return Response.json([]);
    return Response.json({ detail: 'unexpected URL' }, { status: 404 });
  });
  render(
    <MemoryRouter initialEntries={['/sources']}>
      <Routes>
        <Route path="/sources" element={<SourcesPage />} />
        <Route path="/sources/:sourceId" element={<SourcePage />} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: '导入材料' }));
  const input = screen.getByLabelText('上传材料文件');
  expect(input).toHaveAttribute('accept', '.md,.txt,.pdf,.docx,.pptx,.xlsx');
  expect(screen.getByText('Markdown / TXT / PDF / Word / PPT / Excel · 最大 10 MiB')).toBeVisible();
  expect(screen.getByText('PDF 后台解析，最多 40 页，支持普通中英文扫描页。')).toBeVisible();
  await userEvent.upload(input, file);
  expect(await screen.findByRole('heading', { name: '材料摘要' })).toBeVisible();
  expect(upload).toHaveBeenCalledExactlyOnceWith(file);
  expect(screen.getByRole('table')).toHaveTextContent('验收');
  expect(screen.getByRole('link', { name: '下载原件' })).toHaveAttribute(
    'href',
    '/api/source-versions/office-v1/original',
  );
});

it('clears the file input value after selection so the same filename can be re-uploaded after an error', async () => {
  const first = new File(['bad'], '修正重传.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const second = new File(['good'], '修正重传.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  let attempts = 0;
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/sources/upload' && options?.method === 'POST') {
      attempts += 1;
      if (attempts === 1) {
        return Response.json({ detail: '文件已损坏' }, { status: 422 });
      }
      return Response.json(
        {
          id: 'office-retry',
          version_id: 'office-retry-v1',
          version: 1,
          title: '修正重传.docx',
          kind: 'file',
          origin: null,
          status: 'ready',
          body_format: 'markdown',
          original_available: true,
          segments: [],
        },
        { status: 201 },
      );
    }
    if (url === '/api/sources/office-retry') {
      return Response.json({
        id: 'office-retry',
        version_id: 'office-retry-v1',
        version: 1,
        title: '修正重传.docx',
        kind: 'file',
        origin: null,
        status: 'ready',
        body_format: 'markdown',
        original_available: true,
        segments: [],
      });
    }
    if (url === '/api/source-versions/office-retry-v1/content') {
      return Response.json({ text: '重试成功正文', segments: [] });
    }
    if (['/api/sources', '/api/deliveries', '/api/asset-deletions'].includes(url)) return Response.json([]);
    return Response.json({ detail: 'unexpected URL' }, { status: 404 });
  });
  render(
    <MemoryRouter initialEntries={['/sources']}>
      <Routes>
        <Route path="/sources" element={<SourcesPage />} />
        <Route path="/sources/:sourceId" element={<SourcePage />} />
      </Routes>
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: '导入材料' }));
  const input = screen.getByLabelText('上传材料文件') as HTMLInputElement;
  await userEvent.upload(input, first);
  expect(await screen.findByText('文件已损坏')).toBeVisible();
  expect(input.value).toBe('');
  await userEvent.upload(input, second);
  expect(await screen.findByText('重试成功正文')).toBeVisible();
  expect(attempts).toBe(2);
});
