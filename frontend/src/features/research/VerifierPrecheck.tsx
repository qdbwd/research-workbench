import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';
import { precheckVerifier, useScopedCommand, type Precheck } from './autopilotApi';
import { type Detail } from './experimentApi';
export function checkLabel(check: Precheck | null | undefined, sha: string) {
  if (!check) return '未预审';
  if (check.verifier_sha256 !== sha) return '已过期：裁判源码已变更';
  if (check.status === 'completed')
    return { low: '低风险', medium: '中风险', high: '高风险', unknown: '风险尚不明确' }[
      check.risk_level
    ];
  return { skipped_offline: '已跳过（当前为离线模式）', disabled: '已关闭', failed: '预审失败' }[
    check.status
  ];
}
export function VerifierPrecheck({
  task,
  series,
  disabled,
  onChecked,
}: {
  task: string;
  series: Detail;
  disabled: string;
  onChecked: (v: Precheck) => void;
}) {
  const cmd = useScopedCommand(task + ':' + series.id);
  const [cached, set] = useState<Precheck>();
  const server = series.verifier_precheck;
  const check = cached && (!server || cached.checked_at >= server.checked_at) ? cached : server;
  const label = checkLabel(check, series.verifier_sha256),
    current = check?.verifier_sha256 === series.verifier_sha256;
  const tone =
    check && !current
      ? 'warning'
      : check?.status === 'failed' || (check?.status === 'completed' && check.risk_level === 'high')
        ? 'danger'
        : check?.status === 'completed' && check.risk_level === 'medium'
          ? 'warning'
          : check?.status === 'completed' && check.risk_level === 'low'
            ? 'success'
            : 'neutral';
  function run() {
    const force = !!check;
    void cmd.execute(
      [series.verifier_sha256, force],
      (operation_id, sig) => precheckVerifier(task, series.id, { operation_id, force }, sig),
      (v) => {
        set(v);
        onChecked(v);
      },
    );
  }
  return (
    <section
      data-research-controls
      aria-label="锁裁判前科学性预审"
      className="grid min-w-0 gap-1.5 border-t border-line pt-3 text-xs text-control"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <strong className="inline-flex items-center gap-1.5 text-sm text-ink">
          <ShieldCheck size={15} aria-hidden="true" />
          锁裁判前科学性预审
        </strong>
        <Button
          compact
          variant="secondary"
          disabled={!!disabled || cmd.busy}
          aria-describedby={disabled ? 'precheck-readonly' : undefined}
          onClick={run}
        >
          {cmd.busy
            ? '正在预审…'
            : !check
              ? '运行科学性预审'
              : check.status === 'failed'
                ? '重试预审'
                : '重新预审'}
        </Button>
      </div>
      <div>
        <StatusPill tone={tone}>{label}</StatusPill>
      </div>
      {disabled && <small id="precheck-readonly">{disabled}</small>}
      {current && check?.summary && <p className="m-0 [overflow-wrap:anywhere]">{check.summary}</p>}
      {current && !!check?.findings?.length && (
        <ul className="m-0 max-h-32 overflow-y-auto pl-5 [overflow-wrap:anywhere]">
          {check.findings.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      )}
      <p className="m-0 text-muted">
        检查评测样本、真值泄漏与刷分风险。预审仅供参考，不阻断你人工锁定裁判。
      </p>
      <ErrorBox message={cmd.error} />
    </section>
  );
}
