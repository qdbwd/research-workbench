import type { Run } from '../../shared/types/types';
import { displayResearchTitle } from '../research/api';

type RunLabel = Pick<Run, 'task' | 'origin'> & Partial<Pick<Run, 'input'>>;

export function isAutomaticResearch(run: RunLabel) {
  return (run.origin === 'automatic' && Boolean(run.input?.research))
    || run.task?.startsWith('研发协调器依据用户已确认的授权安排本次工作');
}

export function runTitle(run: RunLabel, limit?: number): string {
  if (!isAutomaticResearch(run)) return limit ? displayResearchTitle(run.task ?? '', limit) : run.task;
  const research = run.input?.research;
  const round = research?.automatic_round ? ` · 第 ${research.automatic_round} 轮` : '';
  const title = research?.task_title ? '（' + displayResearchTitle(research.task_title, limit ?? 40) + '）' : '';
  return '研发自主推进' + round + title;
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${Number((ms / 1000).toFixed(2))}s`;
}

export const runKindLabels = {
  agent: '智能体任务',
  material: '材料解析',
  context_compaction: '上下文压缩',
  memory_classification: '记忆分类',
  evolution_review: '后台复盘',
  research_start: '研发任务登记',
  conversation_fork: '会话分支',
};
