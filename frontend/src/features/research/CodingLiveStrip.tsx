import { useId } from 'react';
import { Button } from '../../shared/ui/Button';
import { companionTab, type PreviewTabSpec } from '../chat/preview/spec';
import type { ResearchTask } from './api';
import { CodingCard, pendingQuestion } from './CodingCard';
import { active, experimentUrl, useCoding, type Delegation } from './codingBridgeApi';

export function CodingLiveStrip({
  task,
  branch,
  readonly,
  openCompanion,
  onRefreshTask,
}: {
  task: ResearchTask;
  branch: string;
  readonly: boolean;
  onRefreshTask?: () => void;
  openCompanion: (spec: PreviewTabSpec) => void;
}) {
  const { status, items, details, handoffs = [], error, refresh } = useCoding(task.id, branch);
  const questions = (d: Delegation) =>
    details.find((x) => x.delegation.id === d.id)?.clarifications ?? [];
  const urgency = (d: Delegation) =>
    Number(
      d.status === 'awaiting_approval' ||
        d.status === 'awaiting_permission' ||
        !!pendingQuestion(questions(d)),
    );
  const jobs = items
    .filter((d) => active(d) || d.status === 'awaiting_approval')
    .sort((a, b) => urgency(b) - urgency(a))
    .concat(handoffs);
  const errorId = useId();
  const failure = error && (
    <div id={errorId} role="alert" className="text-xs text-control">
      {error}{' '}
      <Button compact variant="secondary" onClick={refresh}>
        重试
      </Button>
    </div>
  );
  if (!status?.feature_enabled || !jobs.length) return failure || null;
  const reason =
    readonly || task.viewed_branch_archived || task.status !== 'open'
      ? '当前研发分支为只读状态，不可批准或提交外部编码回复。'
      : '';
  return (
    <section aria-label="外部编码实况" className="grid min-w-0 gap-1.5">
      {failure}
      {jobs.map((d, i) => (
        <CodingCard
          key={d.id}
          job={d}
          questions={questions(d)}
          status={status}
          version={task.control_version}
          refresh={refresh}
          onConflict={onRefreshTask}
          reasonId={!reason && error ? errorId : undefined}
          reason={reason || error || ''}
          secondary={i > 0}
          open={() =>
            openCompanion(
              companionTab(
                'research',
                experimentUrl(d),
                '研发工作台 · ' + task.title,
                '独立实验 · 外部协同编码',
              ),
            )
          }
        />
      ))}
    </section>
  );
}
