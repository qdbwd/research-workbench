import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';
import { ChangeCard, type Change } from './LearningJourneyList';

afterEach(cleanup);

const change: Change = {
  id: 'patch',
  action: 'patch',
  target_kind: 'skill',
  conversation_id: null,
  conversation_deleted: true,
  created_at: '2026-12-01',
  review_state: 'applied',
  applied_revision: 32,
  diff_summary: {},
};

it('仅旧版删会话后理由与差异均为空时解释缺失，保留回滚入口', () => {
  const card = (fields: Partial<Change>) => (
    <MemoryRouter>
      <ChangeCard change={{ ...change, ...fields }} refreshed={() => {}} />
    </MemoryRouter>
  );
  const { rerender } = render(card({}));
  expect(screen.getByText(/早期历史记录的改动说明与差异/)).toBeVisible();
  expect(screen.getByText('已生效，支持单项回滚')).toBeVisible();
  expect(screen.queryByText(/r32/)).toBeNull();
  expect(screen.getByRole('button', { name: /回滚/ })).toBeEnabled();
  for (const fields of [
    { conversation_deleted: false },
    { diff_summary: { reason: '补充来源规则' } },
    { diff_summary: { unified_diff: '-旧规则\n+新规则' } },
  ]) {
    rerender(card(fields));
    expect(screen.queryByText(/早期历史记录/)).toBeNull();
  }
  rerender(card({ review_state: 'pending_review' }));
  expect(screen.getByText('批准后立即生效，支持单项回滚')).toBeVisible();
  rerender(card({ review_state: 'rolled_back', diff_summary: { rollback_revision: 33 } }));
  expect(screen.getByText('已回滚此次变更')).toBeVisible();
  expect(screen.queryByText(/回滚修订 33/)).toBeNull();
});
