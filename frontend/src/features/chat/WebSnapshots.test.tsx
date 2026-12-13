import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceContext } from '../../shared/state/workspace';
import { RunOutputSummaryCard } from './RunOutputSummaryCard';
import { WebSnapshotsSection } from './WebSnapshotsSection';
import { PreviewPane } from './preview/PreviewPane';
import { snapshotPreview } from './preview/spec';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const item = {
  id: 'a',
  title: '规范',
  domain: 'example.org',
  url: 'https://example.org',
  authority_tier: 'primary',
  can_retain: true,
  status: 'active',
  content_kind: 'html',
};
it.each([false, true])(
  'lazy snapshots, defaults, retain receipts and branch conflict %s',
  async (bound) => {
    const refresh = vi.fn();
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, o: RequestInit) => {
      if (path.endsWith('/retain')) {
        const body = JSON.parse(String(o.body));
        bodies.push(body);
        if (body.branch_id) return Response.json({ detail: '分支忙' }, { status: 409 });
        const entry = { snapshot_id: 'a', title: '规范', collection_ids: [] };
        return Response.json({
          retained: [entry],
          already_retained: [{ ...entry, snapshot_id: 'b' }],
          failed: [{ snapshot_id: 'c', detail: '已过期' }],
        });
      }
      if (path.endsWith('collections')) return Response.json([{ id: 'lib', name: '论文库' }]);
      if (path.endsWith('web-snapshots'))
        return Response.json({
          items: [
            item,
            { ...item, id: 'b', title: '解读', authority_tier: 'secondary' },
            { ...item, id: 'c', title: '笔记', authority_tier: 'community' },
          ],
        });
      return Response.json({});
    });
    render(
      <MemoryRouter>
        <WorkspaceContext.Provider value={{ refresh, version: 0 }}>
          <RunOutputSummaryCard
            runId="r"
            counts={{
              web_snapshots: 3,
              total: 3,
              captured_sources: 0,
              drafts: 0,
              deliveries: 0,
              research_deliveries: 0,
              research_experiments: 0,
              research_map_updates: 0,
              research_focus_updates: 0,
            }}
            branch={bound ? { taskId: 't', branchId: 'br', branchName: 'main' } : undefined}
          />
        </WorkspaceContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.queryByText('规范')).toBeNull();
    fireEvent.click(screen.getByText('展开'));
    fireEvent.click(await screen.findByText('精选保留到材料库…'));
    const d = within(await screen.findByRole('dialog'));
    expect(await d.findByLabelText('论文库')).not.toBeChecked();
    expect(d.getByLabelText(/规范/)).toBeChecked();
    expect(d.getByLabelText(/解读/)).not.toBeChecked();
    expect(!!d.queryByText(/同时加入当前研发分支/)).toBe(bound);
    fireEvent.click(d.getByText('确认保留'));
    if (bound) {
      fireEvent.click(await d.findByText('取消加入研发分支并继续保留'));
      expect(bodies[0]).toMatchObject({ research_task_id: 't', branch_id: 'br' });
    }
    expect(await d.findByText(/新保留到材料库/)).toBeVisible();
    expect(d.getByText(/已在材料库中/)).toBeVisible();
    expect(d.getByText(/未能保留/)).toBeVisible();
    expect(d.getByRole('link', { name: /原网页/ })).toHaveAttribute('href', item.url);
    expect(bodies.at(-1)).toEqual({ snapshot_ids: ['a'], collection_ids: [] });
    expect(refresh).toHaveBeenCalledOnce();
  },
);
it('pages in the viewer and replaces expired content with its external link', async () => {
  vi.stubGlobal('fetch', async (path: string) =>
    path.includes('/old?')
      ? Response.json(
          { code: 'web_snapshot_expired', detail: '已过期', meta: item },
          { status: 410 },
        )
      : Response.json({
          ...item,
          content: path.includes('start=6000') ? '后段' : '首段',
          next_start: 6000,
          has_more: path.includes('start=0'),
          total_chars: 6002,
          end: 6000,
        }),
  );
  const view = (id: string) => {
    const tab = snapshotPreview(id, '资料');
    return (
      <MemoryRouter>
        <PreviewPane
          tabs={[tab]}
          active={tab}
          narrow
          activate={vi.fn()}
          collapse={vi.fn()}
          close={vi.fn()}
        />
      </MemoryRouter>
    );
  };
  const { rerender } = render(view('a'));
  fireEvent.click(await screen.findByText(/加载更多/));
  expect(await screen.findByText(/首段后段/)).toBeVisible();
  rerender(view('old'));
  expect(await screen.findByRole('link', { name: /打开原网页/ })).toHaveAttribute('href', item.url);
  expect(screen.queryByText(/首段/)).toBeNull();
});

it('shows unavailable retention copy in snapshots section and retry button on non-410 preview errors', async () => {
  let previewAttempt = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('web-snapshots')) {
      return Response.json({ items: [{ ...item, can_retain: false }], total: 1, run_id: 'r' });
    }
    previewAttempt++;
    if (previewAttempt === 1) {
      return Response.json({ detail: '暂时无法读取快照' }, { status: 500 });
    }
    return Response.json({
      ...item,
      content: '重试后正文',
      next_start: null,
      has_more: false,
      total_chars: 5,
      end: 5,
      expires_at: '2026-12-13T00:00:00Z',
    });
  });

  render(
    <MemoryRouter>
      <WorkspaceContext.Provider value={{ refresh: vi.fn(), version: 0 }}>
        <WebSnapshotsSection runId="r" />
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
  expect(await screen.findByText('没有可保留的临时网页')).toBeVisible();
  expect(screen.getByRole('button', { name: '精选保留到材料库…' })).toBeDisabled();

  const tab = snapshotPreview('retry-id', '资料');
  render(
    <MemoryRouter>
      <WorkspaceContext.Provider value={{ refresh: vi.fn(), version: 0 }}>
        <PreviewPane
          tabs={[tab]}
          active={tab}
          narrow
          activate={vi.fn()}
          collapse={vi.fn()}
          close={vi.fn()}
        />
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );
  expect(await screen.findByText('暂时无法读取快照')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('重试后正文')).toBeVisible();
  const countSpan = screen.getByText('已显示 5 / 5 字');
  const doneSpan = screen.getByText('已显示全部正文');
  expect(countSpan.tagName).toBe('SPAN');
  expect(doneSpan.tagName).toBe('SPAN');
  expect(countSpan).not.toBe(doneSpan);
  expect(countSpan.parentElement).toBe(doneSpan.parentElement);
});

it('renders web snapshot content with Markdown headings, bold text, and links instead of raw syntax', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      ...item,
      content: '## 架构要点\n\n包含 **核心结论** 与 [官方文档](https://docs.example.org/spec)。',
      next_start: null,
      has_more: false,
      total_chars: 52,
      end: 52,
      expires_at: '2026-12-13T00:00:00Z',
    }),
  );
  const tab = snapshotPreview('md-1', '资料');
  render(
    <MemoryRouter>
      <WorkspaceContext.Provider value={{ refresh: vi.fn(), version: 0 }}>
        <PreviewPane
          tabs={[tab]}
          active={tab}
          narrow
          activate={vi.fn()}
          collapse={vi.fn()}
          close={vi.fn()}
        />
      </WorkspaceContext.Provider>
    </MemoryRouter>,
  );

  const heading = await screen.findByRole('heading', { level: 2, name: '架构要点' });
  expect(heading).toBeVisible();
  expect(screen.getByText('核心结论').tagName).toBe('STRONG');
  const docLink = screen.getByRole('link', { name: '官方文档' });
  expect(docLink).toHaveAttribute('href', 'https://docs.example.org/spec');
  expect(docLink).toHaveAttribute('target', '_blank');
  expect(screen.queryByText(/## 架构要点/)).not.toBeInTheDocument();
  expect(screen.queryByText(/\*\*核心结论\*\*/)).not.toBeInTheDocument();
});
