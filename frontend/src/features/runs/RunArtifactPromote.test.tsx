import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ResourceUnavailable } from '../../shared/ui/components';
import { BrowserScreenshotButton } from './BrowserScreenshotButton';
import { RunArtifactPage } from './RunsPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('explicitly promotes a text artifact to library and workspace with clickable links', async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.startsWith('/api/runs/run-1/artifacts/art-1?start=')) {
      return Response.json({
        artifact_id: 'art-1',
        kind: 'tool_result',
        text: '测试长产物全文',
        start: 0,
        end: 7,
        total_length: 7,
        next_start: null,
        can_promote_library: true,
        can_save_workspace: true,
        promoted_source_url: null,
      });
    }
    if (url === '/api/runs/run-1/artifacts/art-1/promote') {
      const body = JSON.parse(String(options?.body ?? '{}'));
      if (body.target === 'library') {
        return Response.json({
          target: 'library',
          source_id: 'src-9',
          version_id: 'ver-9',
          source_url: '/sources/src-9?version=ver-9',
          already_promoted: false,
        });
      }
      return Response.json({
        target: 'workspace',
        workspace_path: 'outputs/saved-artifacts/tool-12345678.txt',
        viewer_url: '/workspace?path=outputs/saved-artifacts/tool-12345678.txt',
        already_exists: false,
      });
    }
    return Response.json({ detail: 'unexpected' }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/runs/run-1/artifacts/art-1']}>
      <Routes>
        <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('测试长产物全文')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '保存到材料库' }));
  expect(await screen.findByRole('link', { name: /已保存到材料库/ })).toHaveAttribute(
    'href',
    '/sources/src-9?version=ver-9',
  );
  await user.click(screen.getByRole('button', { name: '保存到工作区' }));
  expect(await screen.findByText('outputs/saved-artifacts/tool-12345678.txt')).toBeVisible();
  expect(await screen.findByRole('link', { name: '查看文件 →' })).toHaveAttribute(
    'href',
    '/workspace?path=outputs/saved-artifacts/tool-12345678.txt',
  );
});

it('FE-P1-2: resets local promotion and pagination state cleanly when switching between artifacts', async () => {
  const seenUrls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      seenUrls.push(url);
      if (url.startsWith('/api/runs/run-1/artifacts/art-1?start=')) {
        const start = Number(new URL(url, 'http://localhost').searchParams.get('start') ?? 0);
        return Response.json({
          artifact_id: 'art-1',
          kind: 'tool_result',
          text: start === 0 ? '产物一第一段' : '产物一第二段',
          start,
          end: start + 6,
          total_length: 12,
          next_start: start === 0 ? 6 : null,
          can_promote_library: true,
          can_save_workspace: true,
          promoted_source_url: null,
        });
      }
      if (url.startsWith('/api/runs/run-1/artifacts/art-2?start=')) {
        return Response.json({
          artifact_id: 'art-2',
          kind: 'tool_result',
          text: '产物二独立正文',
          start: 0,
          end: 7,
          total_length: 7,
          next_start: null,
          can_promote_library: true,
          can_save_workspace: true,
          promoted_source_url: null,
        });
      }
      if (url === '/api/runs/run-1/artifacts/art-1/promote' && options?.method === 'POST') {
        const body = JSON.parse(String(options.body ?? '{}'));
        if (body.target === 'library') {
          return Response.json({
            target: 'library',
            source_id: 'src-1',
            version_id: 'ver-1',
            source_url: '/sources/src-1?version=ver-1',
            already_promoted: false,
          });
        }
        return Response.json({
          target: 'workspace',
          workspace_path: 'outputs/saved-artifacts/art1-12345678.txt',
          viewer_url: '/workspace?path=outputs/saved-artifacts/art1-12345678.txt',
          already_exists: false,
        });
      }
      return Response.json({ detail: 'unexpected' }, { status: 404 });
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/runs/run-1/artifacts/art-1']}>
      <Link to="/runs/run-1/artifacts/art-2">切换到产物二</Link>
      <Routes>
        <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('产物一第一段')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '下一段' }));
  expect(await screen.findByText('产物一第二段')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '保存到材料库' }));
  expect(await screen.findByRole('link', { name: /已保存到材料库/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: '保存到工作区' }));
  expect(await screen.findByText('outputs/saved-artifacts/art1-12345678.txt')).toBeVisible();

  // 同路由 SPA 切换到 art-2：必须重置分页（start=0）与所有保存态，不能串挂 art-1 的链接
  await user.click(screen.getByRole('link', { name: '切换到产物二' }));
  expect(await screen.findByText('产物二独立正文')).toBeVisible();
  expect(seenUrls).toContain('/api/runs/run-1/artifacts/art-2?start=0');
  expect(screen.queryByText('outputs/saved-artifacts/art1-12345678.txt')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /已保存到材料库/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '保存到材料库' })).toBeVisible();
  expect(screen.getByRole('button', { name: '保存到工作区' })).toBeVisible();
});

it('FE-P2-5: ResourceUnavailable never misclassifies 500, 403, or network errors as deleted or expired', async () => {
  const { rerender } = render(<ResourceUnavailable status={500} message="服务器内部错误" />);
  expect(screen.getByRole('alert')).toHaveTextContent('服务器内部错误');
  expect(screen.queryByText(/已被移动或删除/)).not.toBeInTheDocument();
  expect(screen.queryByText(/超过 30 天/)).not.toBeInTheDocument();

  rerender(<ResourceUnavailable status={403} message="无权限访问该资源" />);
  expect(screen.getByRole('alert')).toHaveTextContent('无权限访问该资源');
  expect(screen.queryByText(/已被移动或删除/)).not.toBeInTheDocument();
  expect(screen.queryByText(/超过 30 天/)).not.toBeInTheDocument();

  // 断网场景：fetch 抛出 TypeError 时 errorStatus 为 null，不得误判为已删除或过期
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  cleanup();
  render(
    <MemoryRouter initialEntries={['/runs/run-1/artifacts/offline']}>
      <Routes>
        <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryByText(/已被移动或删除/)).not.toBeInTheDocument();
  expect(screen.queryByText(/超过 30 天/)).not.toBeInTheDocument();
});

it('renders gentle empty cards for 410 expired and 404 deleted run artifacts', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('expired')
        ? Response.json({ detail: '已过期' }, { status: 410 })
        : Response.json({ detail: '未找到' }, { status: 404 }),
    ),
  );
  const { unmount } = render(
    <MemoryRouter initialEntries={['/runs/run-1/artifacts/expired']}>
      <Routes>
        <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(
    await screen.findByText(/该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区/),
  ).toBeVisible();
  unmount();

  render(
    <MemoryRouter initialEntries={['/runs/run-1/artifacts/missing']}>
      <Routes>
        <Route path="/runs/:runId/artifacts/:artifactId" element={<RunArtifactPage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText('该文件或文档已被移动或删除')).toBeVisible();
});

it('saves browser screenshot to workspace from preview dialog', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/runs/run-1/artifacts/shot-1/promote') {
        return Response.json({
          target: 'workspace',
          workspace_path: 'outputs/saved-artifacts/screenshot-abcdef12.png',
          viewer_url: '/workspace?path=outputs/saved-artifacts/screenshot-abcdef12.png',
          already_exists: false,
        });
      }
      return Response.json({}, { status: 404 });
    }),
  );
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <BrowserScreenshotButton runId="run-1" artifactId="shot-1" />
    </MemoryRouter>,
  );
  await user.click(screen.getByRole('button', { name: '查看取证截图 (PNG)' }));
  await user.click(await screen.findByRole('button', { name: '保存到工作区' }));
  expect(await screen.findByRole('link', { name: /已保存到工作区/ })).toHaveAttribute(
    'href',
    '/workspace?path=outputs/saved-artifacts/screenshot-abcdef12.png',
  );
});
