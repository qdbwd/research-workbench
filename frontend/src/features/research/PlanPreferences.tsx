import './planControls.css';
import { Select } from '../../shared/ui/Select';
import { Switch } from '../../shared/ui/Switch';
import type { CodingAgent, Profile } from './autopilotApi';
export const profileNames: Record<Profile, string> = {
  standard: '标准',
  extended: '宽松长程',
  off: '关闭软停顿',
};
export type Prefs = {
  checkpoint_profile: Profile;
  auto_external_coding: boolean;
  external_agent: CodingAgent;
};
export const defaults: Prefs = {
  checkpoint_profile: 'standard',
  auto_external_coding: false,
  external_agent: 'codex',
};
export function PlanPreferences({
  value,
  change,
  disabled = false,
  showSteps = false,
}: {
  value: Prefs;
  change: (x: Prefs) => void;
  disabled?: boolean;
  showSteps?: boolean;
}) {
  return (
    <div className="grid min-w-0 gap-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <strong>阶段检查点档位</strong>
          <div className="text-muted">
            {showSteps
              ? '标准约 200 步，宽松长程约 500 步；关闭软停顿仍有 1000 步硬上限。'
              : '触达检查点时保存进度，等你核对后继续。'}
          </div>
        </div>
        <Select
          aria-label="阶段检查点档位"
          value={value.checkpoint_profile}
          disabled={disabled}
          onValueChange={(v) => change({ ...value, checkpoint_profile: v as Profile })}
        >
          {Object.entries(profileNames).map(([k, n]) => (
            <Select.Option key={k} value={k}>
              {n}
            </Select.Option>
          ))}
        </Select>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Switch
          checked={value.auto_external_coding}
          disabled={disabled}
          onChange={(v) => change({ ...value, auto_external_coding: v })}
        >
          允许自动委派外部编程
        </Switch>
        {value.auto_external_coding && (
          <Select
            aria-label="自动委派外部编程工具"
            value={value.external_agent}
            disabled={disabled}
            onValueChange={(v) => change({ ...value, external_agent: v as CodingAgent })}
          >
            <Select.Option value="codex">Codex（推荐）</Select.Option>
            <Select.Option value="antigravity">Antigravity</Select.Option>
          </Select>
        )}
      </div>
      <p className="m-0 text-muted">仅用于写裁判草稿或实验代码，锁定评测裁判始终由你决定。</p>
      {value.auto_external_coding && value.external_agent === 'antigravity' && (
        <p
          role="note"
          className="m-0 rounded-lg border border-[#eed7ab] bg-[#fef8ec] p-2 text-[#80551d]"
        >
          合规提示：Antigravity 个人订阅不适合无人值守的长程运行，请核对订阅条款，或选用
          Codex、保持人工逐轮委派。
        </p>
      )}
    </div>
  );
}
