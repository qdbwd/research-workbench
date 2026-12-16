import { useRef, useState } from 'react';
import { ApiError, api, messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi } from './api';
import type { ResearchTask } from './api';

type Action = 'pause' | 'resume' | 'cancel' | 'reopen' | 'complete';

export function ReopenDialog({ busy, error, onClose, onConfirm }: {
  busy: boolean; error: string; onClose: () => void; onConfirm: () => void;
}) {
  return <Dialog title="重新打开任务？" busy={busy} onClose={onClose} footer={<>
    <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>返回</Button>
    <Button type="button" disabled={busy} onClick={onConfirm}>{busy ? '正在打开…' : '确认重新打开'}</Button>
  </>}>
    <p>任务将恢复为「进行中」，可继续在活跃分支对话与提交。已中止的自动迭代不会自动恢复，需要时请重新开启。</p>
    <ErrorBox message={error} />
  </Dialog>;
}
type ControlRequest = {
  action: Action;
  expected_control_version: number;
  operation_id: string;
};

export function ResearchControls({ task, onChanged }: {
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
}) {
  const [completing, setCompleting] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<ControlRequest | null>(null);
  // 控制请求与简报修订使用不同版本。响应丢失后保留原操作编号。
  async function control(action: Action) {
    if (busy) return;
    if (pending.current?.action !== action || pending.current.expected_control_version !== task.control_version) {
      pending.current = { action, expected_control_version: task.control_version, operation_id: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      const next = await send<ResearchTask>(`${researchApi(task.id)}/control`, pending.current);
      pending.current = null;
      setCompleting(false);
      setReopening(false);
      setConfirming(false);
      onChanged(next);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        pending.current = null;
        setCompleting(false);
        setReopening(false);
        setConfirming(false);
        try {
          onChanged(await api<ResearchTask>(researchApi(task.id)));
        } catch (readError) {
          setError(messageOf(readError));
        }
      }
    } finally {
      setBusy(false);
    }
  }
  const open = task.status === 'open';
  const paused = task.status === 'paused';
  const canReopen = task.status === 'closed' || task.status === 'completed';
  const canCancel = task.status === 'completed' || open || paused || task.status === 'awaiting_acceptance';
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
          {(open || paused) && (
            <Button type="button" className="button-secondary text-xs" disabled={busy}
              onClick={() => void control(open ? 'pause' : 'resume')}>{open ? '暂停' : '继续'}</Button>
          )}
          {canReopen && <Button type="button" variant="secondary" className="text-xs text-brand"
            disabled={busy} onClick={() => { setError(''); setReopening(true); }}>重新打开任务</Button>}
          {open && (task.workbench?.has_accepted_delivery || task.workbench?.latest_delivery?.status === 'accepted') &&
            <Button type="button" variant="secondary" compact disabled={busy}
              onClick={() => { setError(''); setCompleting(true); }}>标记为已完成</Button>}
          {canCancel && <Button type="button" className="button-secondary text-xs text-danger" disabled={busy}
            onClick={() => { setError(''); setConfirming(true); }}>取消任务</Button>}
      </div>
      {completing && open && <CompleteDialog busy={busy} error={error}
        onClose={() => setCompleting(false)} onConfirm={() => void control('complete')} />}
      {reopening && canReopen && <ReopenDialog busy={busy} error={error}
        onClose={() => setReopening(false)} onConfirm={() => void control('reopen')} />}
      {!confirming && !reopening && !completing && error && <div className="w-full"><ErrorBox message={error} /></div>}
      {confirming && <Dialog title="取消研发任务？" busy={busy} onClose={() => setConfirming(false)}
        footer={<>
          <Button type="button" className="button-secondary" disabled={busy} onClick={() => setConfirming(false)}>返回</Button>
          <Button type="button" className="text-white bg-danger border-danger" disabled={busy}
            onClick={() => void control('cancel')}>{busy ? '正在取消…' : '确认取消任务'}</Button>
        </>}>
        <p>取消将结束本次研发。已保存的聊天、简报和材料可以继续查看。</p>
        <ErrorBox message={error} />
      </Dialog>}
    </>
  );
}

export function CompleteDialog({ busy, error, onClose, onConfirm }: {
  busy: boolean; error: string; onClose: () => void; onConfirm: () => void;
}) {
  return <Dialog title="标记为已完成？" busy={busy} onClose={onClose} footer={<>
    <Button variant="secondary" disabled={busy} onClick={onClose}>返回</Button>
    <Button disabled={busy} onClick={onConfirm}>确认完成</Button>
  </>}>
    <p>将任务恢复为已完成态，不改动现有提交与已验收成果。完成后可基于验收里程碑开启新一轮研发。</p>
    <ErrorBox message={error} />
  </Dialog>;
}
