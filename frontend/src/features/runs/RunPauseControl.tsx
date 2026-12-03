import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { messageOf, send } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { ErrorBox } from '../../shared/ui/components';

/** 聊天和详情共用持久暂停入口；关闭页面不会改变运行状态。 */
export function RunPauseControl({ run, onChanged, toolbar = false, onError }: {
  run: Run; onChanged: () => void; toolbar?: boolean; onError?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (
    run.parent_id ||
    !['agent', 'memory_classification'].includes(run.kind) ||
    !['queued', 'running', 'paused', 'waiting_input', 'waiting_children', 'interrupted'].includes(
      run.status,
    )
  )
    return null;
  const paused = run.status === 'paused';
  const pending = !paused && run.pause_requested;
  const button = (
      <Button
        className={toolbar
          ? 'button-secondary button-compact shrink-0 whitespace-nowrap border-[#cde0d8] bg-[#eef5f2] text-xs text-brand'
          : 'quiet button-quiet small shrink-0 whitespace-nowrap text-xs'}
        disabled={busy || pending || run.cancel_requested}
        onClick={async () => {
          setBusy(true);
          setError('');
          onError?.('');
          try {
            await send(
              `/api/runs/${run.id}/${paused ? 'resume' : 'pause'}`,
              paused ? { budgets: {} } : {},
            );
            onChanged();
          } catch (error) {
            if (onError) onError(messageOf(error));
            else setError(messageOf(error));
          } finally {
            setBusy(false);
          }
        }}
      >
        {paused ? <Play size={12} /> : <Pause size={12} />}
        {pending ? '正在收尾暂停…' : paused ? toolbar && run.kind === 'agent' ? '恢复任务' : '继续任务' : '暂停任务'}
      </Button>
  );
  return toolbar ? button : <div>{button}<ErrorBox message={error} /></div>;
}
