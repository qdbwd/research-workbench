import { useEffect, useState } from 'react';
import { ApiError, useResource } from '../../shared/api/api';
import { ErrorBox } from '../../shared/ui/components';
import { Button } from '../../shared/ui/Button';
import { Switch } from '../../shared/ui/Switch';
import {
  executionSettingsUrl,
  patchExecutionSettings,
  useScopedCommand,
  type Settings,
  type SettingsPatch,
} from './autopilotApi';
import { PlanPreferences } from './PlanPreferences';
const builtIn: SettingsPatch = {
  checkpoint_profile: 'standard',
  max_eval_rejections: 2,
  default_auto_external_coding: false,
  default_external_agent: 'codex',
  verifier_precheck_enabled: true,
};
export function ExecutionSettings({
  close,
  onBusyChange,
  onSaved,
}: {
  close: () => void;
  onBusyChange?: (busy: boolean) => void;
  onSaved?: () => void;
}) {
  const [v, bump] = useState(0),
    { data, error, loading } = useResource<Settings>(executionSettingsUrl, v);
  const [draft, edit] = useState<SettingsPatch | null>(null),
    [stale, setStale] = useState(false);
  const cmd = useScopedCommand('execution-settings:' + v),
    values = draft ?? data;
  useEffect(() => {
    onBusyChange?.(cmd.busy);
    return () => onBusyChange?.(false);
  }, [cmd.busy, onBusyChange]);
  function reload() {
    edit(null);
    setStale(false);
    bump((x) => x + 1);
  }
  function save() {
    if (!data || !values || stale) return;
    const {
      checkpoint_profile,
      max_eval_rejections,
      default_auto_external_coding,
      default_external_agent,
      verifier_precheck_enabled,
    } = values;
    const body = {
      checkpoint_profile,
      max_eval_rejections,
      default_auto_external_coding,
      default_external_agent,
      verifier_precheck_enabled,
      expected_revision: data.revision,
    };
    void cmd.execute(
      body,
      (operation_id, sig) => patchExecutionSettings({ ...body, operation_id }, sig),
      () => {
        onSaved?.();
        close();
      },
      (e) => {
        setStale(e instanceof ApiError && e.status === 409);
      },
    );
  }
  return (
    <div data-research-controls className="grid gap-4">
      <p className="m-0 text-xs text-muted">
        修改只影响新开启或下次续跑的推进，不会打断正在执行的研究。
      </p>
      {loading && <span>正在读取推进偏好…</span>}
      {values && (
        <>
          <PlanPreferences
            showSteps
            disabled={cmd.busy || stale}
            value={{
              checkpoint_profile: values.checkpoint_profile,
              auto_external_coding: values.default_auto_external_coding,
              external_agent: values.default_external_agent,
            }}
            change={(p) =>
              edit({
                ...values,
                checkpoint_profile: p.checkpoint_profile,
                default_auto_external_coding: p.auto_external_coding,
                default_external_agent: p.external_agent,
              })
            }
          />
          <div className="grid gap-2 border-t border-line pt-3">
            <strong className="text-sm">独立验收连续打回上限</strong>
            <span className="text-xs text-muted">
              连续打回达到上限时保存进度，等你核对后再继续。
            </span>
            <div className="flex flex-wrap gap-1.5">
              {[1, 2, 3].map((n) => (
                <Button
                  variant="secondary"
                  compact
                  key={n}
                  aria-pressed={values.max_eval_rejections === n}
                  className="aria-pressed:!bg-[#eef5f2] aria-pressed:!text-brand"
                  disabled={cmd.busy || stale}
                  onClick={() => edit({ ...values, max_eval_rejections: n })}
                >
                  {n} 次
                </Button>
              ))}
            </div>
          </div>
          <div className="grid gap-2 border-t border-line pt-3">
            <Switch
              checked={values.verifier_precheck_enabled}
              disabled={cmd.busy || stale}
              onChange={(v) => edit({ ...values, verifier_precheck_enabled: v })}
            >
              锁裁判前启用科学性预审
            </Switch>
            <p className="m-0 text-xs text-muted">
              预审只读检查数据泄漏和评测缺口；离线时跳过，不阻断人工锁定。下载审批、锁裁判与人工终验仍须你决定。
            </p>
          </div>
        </>
      )}
      <ErrorBox message={cmd.error || error} />
      {(stale || error) && (
        <Button compact variant="secondary" onClick={reload}>
          刷新最新版本
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
        <Button
          variant="secondary"
          disabled={!data || cmd.busy || stale}
          onClick={() => edit({ ...builtIn })}
        >
          恢复推进默认
        </Button>
        <Button variant="secondary" disabled={cmd.busy} onClick={close}>
          取消
        </Button>
        <Button disabled={!data || loading || cmd.busy || stale} onClick={save}>
          保存推进偏好
        </Button>
      </div>
    </div>
  );
}
