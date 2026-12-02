import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { ResearchNodeEditor, type ResearchNodeDraft } from './ResearchNodeEditor';
import type { ResearchTask } from './api';
import type { ResearchMap, ResearchNode } from './mapApi';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const node: ResearchNode = {
  id: 'node', parent_id: null, required: true, question: '待编辑主题', status: 'open',
  criteria: '核对证据', reason: '', conclusion: '', details: '', evidence_ids: [], related: [], evidence: [],
};
const parent = { ...node, id: 'parent', question: '候选父主题' };
const map: ResearchMap = { revision_id: 'revision', number: 1, nodes: [node, parent] };
const task = { id: 'task', control_version: 5 } as ResearchTask;

test.each([
  ['上级主题', '候选父主题', 'parent_id', 'parent'],
  ['状态', '调研中', 'status', 'investigating'],
])('selecting only %s enables saving and restores the draft after visiting another topic', async (label, choice, field, value) => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], next_offset: null })));
  const noop = () => {};
  function Topics() {
    const [selected, select] = useState(node);
    const [drafts, setDrafts] = useState<Record<string, ResearchNodeDraft>>({});
    return <>
      <button onClick={() => select(parent)}>查看另一个主题</button>
      <button onClick={() => select(node)}>返回原主题</button>
      <ResearchNodeEditor key={selected.id} task={task} map={map} node={selected} inline draft={drafts[selected.id]}
        onDraft={draft => setDrafts(current => ({ ...current, [selected.id]: draft }))}
        onSaved={noop} onClose={noop} onConflict={noop} />
    </>;
  }
  render(<Topics />);
  expect(screen.getByRole('button', { name: '保存主题' })).toBeDisabled();
  const combo = () => screen.getByRole('combobox', { name: new RegExp('^' + label) });
  await user.click(combo());
  await user.click(screen.getByRole('option', { name: choice }));
  expect(screen.getByRole('button', { name: '保存主题' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '查看另一个主题' }));
  await user.click(screen.getByRole('button', { name: '返回原主题' }));
  expect(combo()).toHaveTextContent(choice);
  const form = screen.getByRole<HTMLFormElement>('form', { name: '编辑研究主题' });
  expect(new FormData(form).get(field)).toBe(value);
  expect(screen.getByRole('button', { name: '保存主题' })).toBeEnabled();
});
