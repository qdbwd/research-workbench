// 关注用户能否安全阅读证据、审阅影响及保留冲突编辑，避免只测试组件实现细节。
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Markdown, ChangeReview, KnowledgeEditor } from './components';
import type { ChangeSet, Knowledge } from '../types/types';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('reading and review boundaries', () => {
  it('distinguishes article, source, snapshot and external icons without changing links or previews', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    render(
      <MemoryRouter>
        <Markdown onOpenFile={open} text={[
          '[文章](/knowledge/doc-1)', '[资料](/sources/src-1)', '[快照](/api/web-snapshots/snap-1)',
          '[外站](https://example.com)', '[网页](http://example.org)', '[锚点](#section)', '[站内](/runs/run-1)',
        ].join(' ')} />
      </MemoryRouter>,
    );
    for (const [name, path, icon] of [
      ['文章', '/knowledge/doc-1', 'lucide-book-open'],
      ['资料', '/sources/src-1', 'lucide-file-text'],
      ['快照', '/api/web-snapshots/snap-1', 'lucide-globe'],
    ]) {
      const link = screen.getByRole('link', { name });
      const svg = link.querySelector('svg');
      expect(svg).toHaveClass('inline-obj-icon', icon);
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('width', '13');
      expect(link).toHaveAttribute('href', path);
      await user.click(link);
      expect(open).toHaveBeenLastCalledWith(path, name, link);
    }
    for (const [name, url] of [['外站', 'https://example.com'], ['网页', 'http://example.org']]) {
      const link = screen.getByRole('link', { name });
      expect(link).toHaveAttribute('href', url);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noreferrer noopener');
      expect(link.lastElementChild).not.toHaveClass('inline-obj-icon');
      expect(link.lastElementChild).toHaveClass('lucide-arrow-up-right', 'inline-block', 'align-[-0.12em]', 'ml-0.5', 'shrink-0');
      expect(link.lastElementChild).toHaveAttribute('aria-hidden', 'true');
      expect(link.lastElementChild).toHaveAttribute('width', '12');
      expect(link.lastElementChild).toHaveAttribute('height', '12');
    }
    for (const name of ['锚点', '站内']) expect(screen.getByRole('link', { name }).querySelector('svg')).toBeNull();
  });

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
  it('renders object links and treats unknown internal paths plainly without executing raw HTML', () => {
    const { container } = render(
      <MemoryRouter>
        <Markdown text={'对象[材料](/sources/abc?version=v1)与[未知](/unknown/path)\n<script>window.bad=1</script>'} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: '材料' })).toHaveAttribute('href', '/sources/abc?version=v1');
    expect(screen.getByRole('link', { name: '未知' })).toHaveAttribute('href', '/unknown/path');
    expect(container.querySelector('script')).toBeNull();
  });

  it('renders retired /api/evidence links as plain anchors without issuing any fetch requests (1B)', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    render(
      <MemoryRouter>
        <Markdown text="历史遗留链接：[旧证据](/api/evidence/legacy-uuid)" />
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: '旧证据' });
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', '/api/evidence/legacy-uuid');
    expect(fetchSpy).not.toHaveBeenCalled();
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

  it('shows direct published article links in ChangeReview for single and multiple non-archive docs', () => {
    const baseDraft: ChangeSet = {
      id: 'cs-pub-1',
      root_id: 'run-1',
      status: 'published',
      revision: 3,
      proactive: false,
      requires_impact_confirmation: false,
      impact_confirmed: false,
      before: {
        'doc/a': {
          id: 'doc/a',
          document_id: 'doc/a',
          version_id: 'v1',
          version: 1,
          title: '旧标题 A',
          body: '旧内容',
          tags: [],
          category: '',
          summary: '',
          archived: false,
        },
      },
      after: {
        'doc/a': { title: '发布后标题 A', body: '新内容' },
      },
      operations: [
        { action: 'archive', document_id: 'doc-archived', title: '被归档旧文', body: '' },
        { action: 'update', document_id: 'doc/a', title: '操作标题 A', body: '新内容' },
      ],
      differences: [],
    };
    const { rerender } = render(
      <MemoryRouter>
        <ChangeReview
          draft={baseDraft}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    const singleLink = screen.getByRole('link', { name: '查看已发布文章 ↗' });
    expect(singleLink).toBeVisible();
    expect(singleLink).toHaveAttribute('href', '/knowledge/doc%2Fa');
    expect(singleLink).toHaveClass('button', 'button-secondary', 'button-compact');
    expect(screen.queryByRole('link', { name: /被归档旧文/ })).toBeNull();

    // 多篇去重 + 标题优先级（after > item.title > before > id）
    const multiDraft: ChangeSet = {
      ...baseDraft,
      id: 'cs-pub-2',
      before: {
        ...baseDraft.before,
        'doc-c': {
          id: 'doc-c',
          document_id: 'doc-c',
          version_id: 'v1',
          version: 1,
          title: '来自 before 的标题 C',
          body: '',
          tags: [],
          category: '',
          summary: '',
          archived: false,
        },
      },
      operations: [
        { action: 'update', document_id: 'doc/a', title: '操作标题 A', body: '新内容' },
        { action: 'update', document_id: 'doc/a', title: '重复操作 A', body: '重复' },
        { action: 'create', document_id: 'doc-b', title: '来自操作项的标题 B', body: '正文 B' },
        { action: 'restore', document_id: 'doc-c', title: '', body: '' },
        { action: 'create', document_id: 'doc-d', title: '', body: '正文 D' },
        { action: 'archive', document_id: 'doc-e', title: '归档 E', body: '' },
      ],
    };
    rerender(
      <MemoryRouter>
        <ChangeReview
          draft={multiDraft}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: '查看已发布文章 ↗' })).toBeNull();
    const linkA = screen.getByRole('link', { name: '查看文章：发布后标题 A ↗' });
    expect(linkA).toHaveAttribute('href', '/knowledge/doc%2Fa');
    expect(linkA).toHaveAttribute('title', '发布后标题 A');
    expect(linkA).toHaveClass('max-w-full', 'min-w-0');
    expect(linkA.querySelector('span.truncate')).toHaveTextContent('查看文章：发布后标题 A ↗');

    const linkB = screen.getByRole('link', { name: '查看文章：来自操作项的标题 B ↗' });
    expect(linkB).toHaveAttribute('href', '/knowledge/doc-b');
    expect(linkB).toHaveAttribute('title', '来自操作项的标题 B');
    expect(linkB).toHaveClass('max-w-full', 'min-w-0');
    expect(linkB.querySelector('span.truncate')).toHaveTextContent('查看文章：来自操作项的标题 B ↗');

    expect(screen.getByRole('link', { name: '查看文章：来自 before 的标题 C ↗' })).toHaveAttribute('href', '/knowledge/doc-c');
    expect(screen.getByRole('link', { name: '查看文章：doc-d ↗' })).toHaveAttribute('href', '/knowledge/doc-d');
    expect(screen.queryByRole('link', { name: /归档 E/ })).toBeNull();

    // 超长标题在 390px 窄屏下通过 max-w-full + 内部 truncate 截断，并保留完整 title 悬停提示
    const longTitle = '超长知识库文章标题用于验证三百九十像素窄屏下直达按钮不会发生横向溢出与布局撑破现象'.repeat(2);
    rerender(
      <MemoryRouter>
        <ChangeReview
          draft={{
            ...baseDraft,
            id: 'cs-pub-long',
            after: {
              'doc-long-1': { title: longTitle, body: '正文 1' },
              'doc-long-2': { title: '第二篇短标题', body: '正文 2' },
            },
            operations: [
              { action: 'create', document_id: 'doc-long-1', title: longTitle, body: '正文 1' },
              { action: 'create', document_id: 'doc-long-2', title: '第二篇短标题', body: '正文 2' },
            ],
          }}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    const longLink = screen.getByRole('link', { name: `查看文章：${longTitle} ↗` });
    expect(longLink).toHaveAttribute('title', longTitle);
    expect(longLink).toHaveClass('max-w-full', 'min-w-0');
    expect(longLink.querySelector('span.truncate')).toHaveTextContent(`查看文章：${longTitle} ↗`);

    // 非已发布态或 content_removed 时不展示直达链接
    rerender(
      <MemoryRouter>
        <ChangeReview
          draft={{ ...baseDraft, content_removed: true }}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: /查看已发布文章|查看文章：/ })).toBeNull();

    rerender(
      <MemoryRouter>
        <ChangeReview
          draft={{ ...baseDraft, status: 'draft' }}
          busy={false}
          onPublish={async () => {}}
          onReject={async () => {}}
          onEdit={async () => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: /查看已发布文章|查看文章：/ })).toBeNull();
  });
});
