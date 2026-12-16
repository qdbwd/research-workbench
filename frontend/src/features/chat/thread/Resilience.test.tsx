import '@testing-library/jest-dom/vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { it, expect, afterEach } from 'vitest';
import { TurnView } from './TurnView';
import type { ThreadItem } from './threadStore';
afterEach(cleanup);
it('hides settled retries and retains fallback in the timeline', () => {
  const retry: ThreadItem = {
    kind: 'model_resilience',
    id: 'retrying:t:1',
    status: 'running',
    attempt: 2,
    max_attempts: 3,
    reason: 'timeout',
    delay_seconds: 2,
  };
  const view = (items: ThreadItem[]) => (
    <MemoryRouter>
      <TurnView
        anchor={null}
        forkBusy={false}
        onFork={async () => {}}
        turn={{
          id: 't',
          status: 'running',
          created_at: '',
          finished_at: null,
          outcome: {},
          cancel_requested: false,
          stop_reason: null,
          items,
        }}
      />
    </MemoryRouter>
  );
  const result = render(view([retry]));
  expect(screen.getByText(/上游响应超时.*2.0 秒.*2 \/ 3/)).toBeVisible();
  result.rerender(
    view([
      { ...retry, status: 'completed' },
      {
        kind: 'model_resilience',
        id: 'fallback:t:1',
        status: 'completed',
        from_model: 'first',
        to_model: 'second',
      },
    ]),
  );
  expect(screen.queryByText(/上游响应超时/)).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent(/first.*备用模型.*second/);
});
