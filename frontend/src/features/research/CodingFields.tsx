import { useId, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { Select } from '../../shared/ui/Select';
import { agents, agentLabel, available, type Agent, type Bridge } from './codingBridgeApi';

export const fields = 'grid min-w-0 gap-3 text-[13px] leading-relaxed [overflow-wrap:anywhere]';
export const row = 'flex flex-wrap items-center gap-2';
export const hint = 'text-xs text-muted';
export const alertStyle = 'text-xs text-[#8b3434]';
export function SystemLink() {
  return (
    <Link className="text-xs text-brand" to="/system#coding-bridge">
      前往系统与维护 ↗
    </Link>
  );
}
export function shortcut(e: KeyboardEvent, submit: () => void, singleLine = false) {
  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && (singleLine || e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submit();
  }
}
export function AgentSelect({
  bridge: b,
  value,
  onChange,
  settings = false,
  label = '选用外部编程智能体',
}: {
  bridge: Bridge;
  value: Agent;
  onChange: (a: Agent) => void;
  settings?: boolean;
  label?: string;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      {label}
      <Select aria-label={label} value={value} onValueChange={(v) => onChange(v as Agent)}>
        {agents.map((a) => {
          const version = b.capabilities?.agents?.[a]?.version,
            ok = available(b, a);
          return (
            <Select.Option key={a} value={a} disabled={!settings && !ok}>
              {agentLabel(a)}（
              {ok
                ? '可用'
                : a === 'codex' && version
                  ? '未就绪，缺少直连适配组件'
                  : '尚未就绪，请检查本机安装'}
              {typeof version === 'string' && version ? ' · ' + version : ''}）
            </Select.Option>
          );
        })}
      </Select>
    </div>
  );
}
export function ModelField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="mb-0 grid min-w-0 gap-1">
      指定模型档位（可选）
      <input
        maxLength={128}
        value={value}
        placeholder="留空使用工具默认模型"
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
export function useLimits(b?: Bridge | null, settings = false) {
  const [timeout, setTimeoutText] = useState(String(b?.default_timeout_seconds ?? 900));
  const [rounds, setRounds] = useState(String(b?.max_auto_clarify_rounds ?? 10));
  const [max, setMax] = useState(String(b?.max_concurrent_acp ?? 1));
  const [checked, check] = useState(false);
  const id = useId();
  const pairs = [
    [
      settings ? '单次默认超时（60–3600 秒）' : '单次硬超时（60–3600 秒）',
      timeout,
      setTimeoutText,
      60,
      3600,
    ],
    ['自动澄清熔断轮数（3–20 轮）', rounds, setRounds, 3, 20],
    ['最大同时编码会话数（1–3）', max, setMax, 1, 3],
  ] as const;
  const errors = pairs
    .slice(0, settings ? 3 : 2)
    .map(([, text, , lo, hi]) =>
      !/^\d+$/.test(text) || Number(text) < lo || Number(text) > hi
        ? '须为 ' + lo + ' 至 ' + hi + ' 之间的整数。'
        : '',
    );
  return {
    timeout: Number(timeout),
    rounds: Number(rounds),
    max: Number(max),
    validate(focus = true) {
      check(true);
      const i = errors.findIndex(Boolean);
      if (focus && i >= 0) document.getElementById(id + i)?.focus();
      return i < 0;
    },
    inputs: (
      <div className="grid gap-3 md:grid-cols-2">
        {errors.map((error, i) => {
          const [label, text, set, lo, hi] = pairs[i];
          return (
            <div
              key={label}
              className={'grid min-w-0 content-start gap-1' + (i === 2 ? ' md:col-span-2' : '')}
            >
              <label className="mb-0" htmlFor={id + i}>
                {label}
              </label>
              <input
                id={id + i}
                type="number"
                min={lo}
                max={hi}
                step={1}
                value={text}
                onChange={(e) => set(e.target.value)}
                aria-invalid={checked && !!error}
                aria-describedby={checked && error ? id + i + '-error' : undefined}
              />
              {checked && error && (
                <span role="alert" className={alertStyle} id={id + i + '-error'}>
                  {error}
                </span>
              )}
            </div>
          );
        })}
      </div>
    ),
  };
}
