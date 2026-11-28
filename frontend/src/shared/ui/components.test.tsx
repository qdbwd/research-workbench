// 关注用户能否安全阅读证据、审阅影响及保留冲突编辑，避免只测试组件实现细节。
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Markdown, ChangeReview, KnowledgeEditor } from './components';
import { clearEvidencePreviewCache } from './EvidenceLink';
import type { ChangeSet, Knowledge } from '../types/types';

afterEach(() => {
  cleanup();
  clearEvidencePreviewCache();
  vi.unstubAllGlobals();
});

describe('reading and review boundaries', () => {
  it('opens immutable deliveries in their independent reader', () => {
    render(
      <MemoryRouter>
        <Markdown text="[交付文件](/api/deliveries/00000000-0000-0000-0000-000000000001/download#L3)" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: '交付文件' })).toHaveAttribute(
      'href',
      '/deliveries/00000000-0000-0000-0000-000000000001#L3',
    );
  });
  it('opens workspace artifacts in the full document reader', () => {
    render(
      <MemoryRouter>
        <Markdown text="[笔记](/api/workspace/download?path=outputs%2Fnote.md)" />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: '笔记' });
    expect(link).not.toHaveAttribute('download');
    expect(link).toHaveAttribute('href', '/files?path=outputs%2Fnote.md');
  });
  it('opens evidence in the source view and does not render embedded raw HTML', () => {
    const { container } = render(
      <MemoryRouter>
        <Markdown text={'证据[原文](/api/evidence/abc)\n<script>window.bad=1</script>'} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: '原文' })).toHaveAttribute('href', '/evidence/abc');
    expect(container.querySelector('script')).toBeNull();
  });

  it('requires visible impact confirmation before publishing a structural change', async () => {
    const user = userEvent.setup();
    const draft: ChangeSet = {
      id: 'draft',
      root_id: 'run',
      status: 'draft',
      revision: 2,
      proactive: false,
      requires_impact_confirmation: true,
      impact_confirmed: false,
      before: {},
      operations: [
        { action: 'archive', document_id: 'old', title: '旧文', body: '' },
        { action: 'create', document_id: 'new', title: '新文', body: '合并后的正文' },
      ],
      differences: [],
    };
    render(
      <MemoryRouter>
        <ChangeReview
          draft={draft}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: '确认并发布' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /已核对/ }));
    expect(screen.getByRole('button', { name: '确认并发布' })).toBeEnabled();
    expect(screen.getByText('合并后的正文')).toBeVisible();
  });

  it('keeps the edited body visible when saving hits a version conflict', async () => {
    const user = userEvent.setup();
    const article: Knowledge = {
      id: 'doc',
      document_id: 'doc',
      version_id: 'v1',
      version: 1,
      title: '原文',
      body: '旧正文',
      tags: [],
      category: '',
      summary: '',
      archived: false,
      relations: [],
      citation_ids: [],
    };
    render(
      <MemoryRouter>
        <KnowledgeEditor
          article={article}
          onCancel={() => {}}
          onSave={async () => {
            throw new Error('version conflict');
          }}
        />
      </MemoryRouter>,
    );
    const editor = screen.getByLabelText('Markdown 正文');
    await user.clear(editor);
    await user.type(editor, '需要保留的修改');
    await user.click(screen.getByRole('button', { name: '保存新版本' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('version conflict');
    expect(editor).toHaveValue('需要保留的修改');
  });

  it('stops bare URL autolinks cleanly before adjacent Chinese punctuation and text', () => {
    render(
      <MemoryRouter>
        <Markdown text="请打开 https://docs.python.org/3/whatsnew/3.12.html（若加载超时则换备用站）。" />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'https://docs.python.org/3/whatsnew/3.12.html' });
    expect(link).toHaveAttribute('href', 'https://docs.python.org/3/whatsnew/3.12.html');
    expect(screen.getByText(/（若加载超时则换备用站）。/)).toBeVisible();
  });

  it('preserves tilde fenced code blocks and strips trailing quotes or unbalanced brackets from bare URLs', () => {
    const { container } = render(
      <MemoryRouter>
        <Markdown
          text={
            "引用 'https://example.com/quoted' 与 [https://example.com/bracketed]\n\n" +
            '~~~\nhttps://example.com/in-tilde-fence（原文不变）\n~~~'
          }
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'https://example.com/quoted' })).toHaveAttribute(
      'href',
      'https://example.com/quoted',
    );
    expect(screen.getByRole('link', { name: 'https://example.com/bracketed' })).toHaveAttribute(
      'href',
      'https://example.com/bracketed',
    );
    const code = container.querySelector('pre code');
    expect(code?.textContent).toContain('https://example.com/in-tilde-fence（原文不变）');
    expect(code?.textContent).not.toContain('<https://example.com/in-tilde-fence>');
  });

  it('shows citation source address and excerpt on hover with cached lazy fetch', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        id: 'ev-hover-1',
        title: '支付网关限流与熔断策略规范 V2',
        text: '渠道 B 必须配置显式 read_timeout，禁止设为 0。',
        start: 120,
        end: 260,
        source_id: 'src-pay-1',
        source_version_id: 'ver-1',
        origin: 'https://docs.example.com/pay-v2',
        citation: '[支付网关限流与熔断策略规范 V2](/api/evidence/ev-hover-1)',
      }),
    );
    vi.stubGlobal('fetch', fetcher);
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Markdown text="详见[规范 V2](/api/evidence/ev-hover-1)" onOpenEvidence={() => {}} />
      </MemoryRouter>,
    );
    expect(fetcher).not.toHaveBeenCalled();
    const link = screen.getByRole('link', { name: '规范 V2' });
    await user.hover(link);
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent('支付网关限流与熔断策略规范 V2');
    expect(tip).toHaveTextContent('https://docs.example.com/pay-v2');
    expect(tip).toHaveTextContent('字符 120–260');
    expect(tip).toHaveTextContent('禁止设为 0');
    expect(fetcher).toHaveBeenCalledTimes(1);

    await user.unhover(link);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    // 再次悬停直接命中内存缓存，不重复发起请求
    await user.hover(link);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('https://docs.example.com/pay-v2');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('shows real workspace file path on hover for local imported sources and knowledge docs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          id: 'ev-local-1',
          title: '2026-10 支付渠道超时故障复盘报告',
          text: '触发原因为渠道 B TLS 握手抖动。',
          start: 0,
          end: 80,
          source_id: 'src-local-1',
          source_version_id: 'ver-local-1',
          origin: '',
          workspace_path: 'uploads/originals/62/62dee7b08ba4a91c',
          citation: '[复盘报告](/api/evidence/ev-local-1)',
        }),
      ),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Markdown text="详见[复盘报告](/api/evidence/ev-local-1)" onOpenEvidence={() => {}} />
      </MemoryRouter>,
    );
    await user.hover(screen.getByRole('link', { name: '复盘报告' }));
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent('data/agent-workspace/uploads/originals/62/62dee7b08ba4a91c');
  });
});
