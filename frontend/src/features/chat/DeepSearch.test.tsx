import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DraftStore, emptyDraft } from './drafts/store';
import { ComposerSession } from './drafts/session';
import { branchPreferences, conversationPreferences } from './drafts/preferences';
import { testSnapshot } from './thread/testSnapshot';
import { MemoryRouter } from 'react-router-dom';
import { ComposerControls } from './ComposerControls';
import { SearchChip } from './SearchChip';
import { DockQuestion } from './thread/DockPromptOverlay';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('one accepted message resets search and preserves browser and focus', async () => {
  const store = new DraftStore(crypto.randomUUID());
  let row = await store.open({ conversationId: 'chat' });
  row = await store.save(row.scope, {
    ...emptyDraft(),
    content: '查资料',
    deepSearch: true,
    searchFocus: 'docs',
    browserMode: 'launch',
  });
  expect(branchPreferences(row.data, false).searchFocus).toBe('docs');
  expect(branchPreferences(row.data, false).deepSearch).toBeFalsy();
  row = await store.prepare(row.scope, row.revision, 'send');
  expect(row.pending?.body).toMatchObject({
    deep_search: true,
    search_focus: 'docs',
    browser_mode: 'launch',
  });
  row = await store.complete(row.scope, row.pending!.id);
  expect(row.data).toMatchObject({ deepSearch: false, searchFocus: 'docs' });
  expect(
    conversationPreferences(
      testSnapshot('chat', {
        last_run_preferences: {
          search_focus: 'academic',
          rag_scope: 'auto',
          collection_ids: [],
          stale_collection_ids: [],
          knowledge_mode: false,
          publication_mode: 'ask',
          knowledge_only: false,
          delegation: true,
          browser_mode: null,
        },
      }),
      false,
    ).searchFocus,
  ).toBe('academic');
  const session = new ComposerSession();
  session.edit({ deepSearch: true });
  session.edit({ knowledgeOnly: true });
  expect(session.snapshot().data.deepSearch).toBe(false);
});
it('keeps four menu actions and blocks deep search in knowledge-only mode', () => {
  vi.stubGlobal('fetch', async () => Response.json({}));
  const noop = vi.fn();
  render(
    <MemoryRouter>
      <ComposerControls
        composerReady
        permission="ask"
        reasoning="default"
        settingBusy={false}
        changeSetting={noop}
        mode="ask"
        setMode={noop}
        knowledgeOnly
        setKnowledgeOnly={noop}
        delegation
        setDelegation={noop}
        materials={[]}
        selected={[]}
        setSelected={noop}
        disabled={false}
        busy={false}
        context={null}
        toggleSearch={noop}
        addons={['知识与学习', '研发模式'].map((label) => ({
          label,
          description: '',
          icon: () => null,
          activate: noop,
        }))}
      />
      <SearchChip focus="docs" change={noop} close={noop} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByLabelText('更多设置与材料'));
  for (const name of ['文件和文件夹', '知识与学习', '研发模式', '本次任务设置'])
    expect(screen.getByRole('menuitem', { name })).toBeEnabled();
  expect(screen.getByRole('menuitem', { name: /深度搜索/ })).toBeDisabled();
  fireEvent.click(screen.getByText(/深度搜索 ·/));
  fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 });
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(4);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('menuitemradio')).toBeNull();
});
it('retires the sent switch without erasing newer text or a separately rearmed switch', async () => {
  const store = new DraftStore(crypto.randomUUID());
  for (const rearm of [false, true]) {
    let row = await store.open({ conversationId: crypto.randomUUID() });
    row = await store.save(row.scope, {
      ...emptyDraft(),
      content: '首轮',
      deepSearch: true,
      deepSearchKey: 'first',
    });
    row = await store.prepare(row.scope, row.revision, 'send');
    await store.save(row.scope, {
      ...row.data,
      content: '下一轮',
      deepSearchKey: rearm ? 'second' : 'first',
    });
    row = await store.complete(row.scope, row.pending!.id);
    expect(row.data.content).toBe('下一轮');
    expect(row.data.deepSearch).toBe(rearm);
  }
});
const plan = {
  id: 'q',
  root_id: 'root',
  run_id: 'child',
  revision: 3,
  kind: 'search_plan',
  request: {
    question: '开始吗？',
    focus: 'docs' as const,
    max_read_pages: 12,
    ttl_hours: 24,
    options: ['approve', 'fallback_light'],
  },
};
it.each([
  ['确认并开始搜索', 'approve'],
  ['改为普通轻搜索', 'fallback_light'],
  ['取消深搜', 'cancel'],
  ['微调', 'custom'],
])('plan action %s', async (label, value) => {
  const http = vi.fn().mockRejectedValue(new Error('断线'));
  vi.stubGlobal('fetch', http);
  render(<DockQuestion question={plan} generation={7} resolved={vi.fn()} paused={false} />);
  if (value === 'custom') {
    const input = screen.getByLabelText('自定义微调要求');
    fireEvent.change(input, { target: { value: ' 限官方 ' } });
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(false);
    expect(http).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('提交确认'));
    await screen.findByText('断线');
    fireEvent.click(screen.getByText('提交确认'));
    expect(http.mock.calls[0][0]).toBe('/api/runs/root/steer');
    expect(JSON.parse(http.mock.calls[0][1].body)).toEqual({
      request_key: expect.any(String),
      expected_generation: 7,
      content: '限官方',
      resume: false,
    });
    expect(http.mock.calls[1][1].body).toBe(http.mock.calls[0][1].body);
    return;
  }
  fireEvent.click(screen.getByText(new RegExp(label)));
  if (value !== 'cancel') fireEvent.click(screen.getByText('提交确认'));
  expect(http).toHaveBeenCalledWith(
    '/api/runs/root/' + (value === 'cancel' ? 'cancel' : 'questions/q/answer'),
    expect.objectContaining({
      body: JSON.stringify(
        value === 'cancel' ? {} : { expected_revision: 3, kind: 'option', value },
      ),
    }),
  );
});
