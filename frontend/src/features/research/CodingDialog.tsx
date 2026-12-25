import { useId, useState } from 'react';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Select } from '../../shared/ui/Select';
import { AgentSelect, ModelField, alertStyle, fields, shortcut, useLimits } from './CodingFields';
import {
  blocked,
  listPath,
  preferred,
  useCodingWrite,
  type BridgeStatus,
  type Delegation,
} from './codingBridgeApi';
import type { Detail } from './experimentApi';
import type { ResearchTask } from './api';

export function CodingDialog({
  task,
  series: s,
  status,
  reason,
  reasonId,
  previous,
  close,
  refresh,
  onConflict,
}: {
  task: ResearchTask;
  series: Detail;
  status: BridgeStatus;
  reason: string;
  reasonId?: string;
  previous?: Delegation;
  close: () => void;
  refresh: () => void;
  onConflict: () => void;
}) {
  const b = status.bridge,
    verifier = s.status === 'draft';
  const goalLabel = verifier ? '本次裁判编写目标与验收要求' : '本次编码目标与研究假设';
  const [snapshot] = useState({ draft: verifier, control: task.control_version, bridge: b?.id });
  const [agent, setAgent] = useState(() => (b ? preferred(b) : 'antigravity'));
  const [goal, setGoal] = useState(previous?.goal ?? ''),
    [model, setModel] = useState('');
  const [parent, setParent] = useState(previous?.parent_experiment_id ?? '');
  const [checked, check] = useState(false);
  const limits = useLimits(b),
    { write, error, busy } = useCodingWrite(refresh, { onConflict });
  const id = useId(),
    invalid = checked && (!goal.trim() || goal.trim().length > 6000);
  const stale =
    snapshot.draft !== verifier ||
    snapshot.control !== task.control_version ||
    snapshot.bridge !== b?.id;
  const disabled = stale
    ? '系列、任务或连接器已变化，请关闭后重新核对。'
    : reason || blocked(status, agent);
  async function submit() {
    check(true);
    if (disabled || busy || !limits.validate()) return;
    if (!goal.trim() || goal.trim().length > 6000) {
      document.getElementById(id)?.focus();
      return;
    }
    if (
      await write('create', listPath(task.id, s.id), {
        repo_role: verifier ? 'verifier' : 'candidate',
        agent_kind: agent,
        goal: goal.trim(),
        ...(model.trim() && { agent_model: model.trim() }),
        ...(!verifier && parent && { parent_experiment_id: parent }),
        timeout_seconds: limits.timeout,
        max_auto_clarify_rounds: limits.rounds,
        expected_control_version: task.control_version,
      })
    )
      close();
  }
  return (
    <Dialog
      size="medium"
      busy={busy}
      title={verifier ? '发起外部协同编写评测裁判（草稿期）' : '发起外部协同编写候选实验代码'}
      onClose={close}
      footer={
        <>
          {(error || disabled) && (
            <div id={reasonId ?? id + '-blocked'} className={'w-full ' + alertStyle} role="alert">
              {error || disabled}
            </div>
          )}
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            disabled={busy || !!disabled}
            aria-describedby={disabled ? (reasonId ?? id + '-blocked') : undefined}
            onClick={submit}
          >
            {busy ? '正在派发…' : '批准并启动外部编码'}
          </Button>
        </>
      }
    >
      <div className={fields}>
        <div className="rounded-xl border border-line bg-canvas p-3 text-control">
          {verifier
            ? '草稿期专用。外部工具仅操作本系列专属「评测裁判区」，交卷经安全准入后由你审阅采纳并锁定。'
            : '外部工具仅操作本系列「候选实验区」，与已锁定的评测裁判和隐藏评测数据物理隔离。'}
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {b && <AgentSelect bridge={b} value={agent} onChange={setAgent} />}
          <ModelField value={model} onChange={setModel} />
        </div>
        {!verifier && (
          <div className="grid gap-1">
            基于哪轮历史实验继续优化（可选）
            <Select aria-label="基于哪轮历史实验继续优化" value={parent} onValueChange={setParent}>
              <Select.Option value="">不指定（从最新代码继续）</Select.Option>
              {s.leaderboard.map((r) => (
                <Select.Option key={r.id} value={r.id}>
                  #{r.iteration_no} · {r.metrics?.primary_value ?? '—'}
                  {s.baseline_experiment_id === r.id ? ' · 当前最佳' : ''}（
                  {r.code_commit_sha ? '快照 ' + r.code_commit_sha.slice(0, 8) : '主助手脚本'}）
                </Select.Option>
              ))}
            </Select>
          </div>
        )}
        {limits.inputs}
        <label className="mb-0 grid gap-1">
          {goalLabel}（支持 Ctrl+Enter 提交）
          <textarea
            id={id}
            aria-invalid={invalid}
            aria-describedby={invalid ? id + '-error' : undefined}
            rows={4}
            value={goal}
            maxLength={6000}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => shortcut(e, submit)}
          />
        </label>
        {invalid && (
          <span id={id + '-error'} role="alert" className={alertStyle}>
            请填写{goalLabel}（1 至 6000 字）。
          </span>
        )}
      </div>
    </Dialog>
  );
}
