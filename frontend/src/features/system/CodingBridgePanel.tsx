import { useEffect, useId, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  CircleAlert,
  CircleCheck,
  Clock,
  Copy,
  Link2,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { AgentSelect, alertStyle, fields, hint, row, useLimits } from '../research/CodingFields';
import {
  agentLabel,
  agents,
  available,
  bridgeUrl,
  experimentUrl,
  roleLabel,
  statusText,
  useCodingWrite,
  type BridgeStatus,
  type PairResult,
} from '../research/codingBridgeApi';

const start = 'rw-bridge run --url http://localhost:8787';
const warning = 'grid gap-2 rounded-xl border border-[#eed7ab] bg-[#fef8ec] p-3 text-xs text-[#80551d]';
type Mode = 'pair' | 'settings' | 'revoke';
const seen = (stamp: string | null) => (stamp ? new Date(stamp).toLocaleString('zh-CN') : '—');
export function bridgeSummary(data: BridgeStatus | null, error: string) {
  const b = data?.bridge;
  if (error)
    return { tone: 'error', stateLabel: '状态读取失败', detail: '请前往「外部接入与策略」重试' } as const;
  if (!data) return { tone: 'idle', stateLabel: '检查中', detail: '正在获取连接状态…' } as const;
  if (!data.feature_enabled)
    return {
      tone: 'idle',
      stateLabel: '未启用',
      detail: '当前部署已停用，原有实验引擎不受影响',
    } as const;
  if (!b)
    return {
      tone: 'idle',
      stateLabel: '未配对',
      detail: '尚未绑定本机连接器',
      action: '前往配对 ↓',
    } as const;
  if (b.online)
    return {
      tone: 'ok',
      stateLabel: '在线',
      detail:
        (b.host_name || b.label) + ' · 并行编码 ' + data.active_acp_count + ' / ' + b.max_concurrent_acp,
      action: '管理设置 ↓',
    } as const;
  return b.status === 'pairing'
    ? ({
        tone: 'warning',
        stateLabel: '等待上线',
        detail: '已生成凭证 ' + b.token_prefix + '…',
        action: '查看启动指引 ↓',
      } as const)
    : ({
        tone: 'idle',
        stateLabel: '离线',
        detail: (b.host_name || b.label) + ' · 最近心跳 ' + seen(b.last_seen_at),
        action: '查看管理 ↓',
      } as const);
}
function CopyLine({ text, token = false }: { text: string; token?: boolean }) {
  const [message, set] = useState('');
  return (
    <div className={row}>
      <code className="min-w-0 flex-1 basis-48 select-all rounded-lg border border-line bg-white p-2 text-xs text-ink [overflow-wrap:anywhere]">
        {text}
      </code>
      <Button
        variant="secondary"
        compact
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            set('已复制到剪贴板');
          } catch {
            set('请选中内容手动复制');
          }
        }}
      >
        <Copy aria-hidden="true" size={14} />
        复制{token ? '凭证' : '命令'}
      </Button>
      {message && <span role="status">{message}</span>}
    </div>
  );
}
function ManageDialog({
  mode,
  data,
  reason,
  close,
  refresh,
}: {
  mode: Mode;
  data: BridgeStatus;
  reason: string;
  close: () => void;
  refresh: () => void;
}) {
  // 弹窗打开时冻结配置版本。重新检查不会把旧草稿套到新的 revision 上。
  const [b] = useState(data.bridge);
  const [label, setLabel] = useState(b?.label ?? '我的研发工作站');
  const [agent, setAgent] = useState(b?.default_agent ?? 'antigravity');
  const [receipt, setReceipt] = useState<PairResult>();
  const [checked, check] = useState(false);
  const limits = useLimits(b, true),
    { write, busy, error } = useCodingWrite(refresh, { bridgeId: b?.id });
  const pair = mode === 'pair',
    settings = mode === 'settings';
  const blocked =
    !pair && b?.id !== data.bridge?.id
      ? '连接器已更换，请关闭窗口后重新核对。'
      : mode === 'revoke'
        ? reason
        : '';
  const blockId = useId(),
    invalid = checked && !label.trim();
  async function save() {
    check(true);
    if (blocked || busy) return;
    const valid = !settings || limits.validate(!!label.trim());
    if (mode !== 'revoke' && !label.trim()) {
      document.getElementById(blockId + '-name')?.focus();
      return;
    }
    if (!valid) return;
    if (pair) {
      const result = await write('pair', bridgeUrl, { label: label.trim() });
      if (result) setReceipt(result);
      return;
    }
    if (!b) return;
    const expected_revision = b.revision;
    if (settings) {
      if (
        await write('settings', bridgeUrl, {
          expected_revision,
          label: label.trim(),
          default_agent: agent,
          default_timeout_seconds: limits.timeout,
          max_auto_clarify_rounds: limits.rounds,
          max_concurrent_acp: limits.max,
        })
      )
        close();
    } else if (await write('revoke', bridgeUrl, { expected_revision })) close();
  }
  if (receipt)
    return (
      <Dialog
        size="medium"
        title="配对凭证已生成（仅展示这一次）"
        onClose={close}
        footer={<Button onClick={close}>我已妥善保存并关闭</Button>}
      >
        <div className={fields}>
          <div className={warning}>
            关闭此窗口后将无法再次查看明文凭证。请立即复制并按下方 3 步完成本机首次连接。
          </div>
          <strong>1. 一次性配对凭证</strong>
          <CopyLine text={receipt.pairing_token} token />
          <strong>2. 本机启动命令（若通过自定义地址访问请替换 --url）</strong>
          <CopyLine text={receipt.bridge_command_hint} />
          <strong>3. 首次连接步骤</strong>
          <ol className="m-0 grid list-decimal gap-2 pl-5">
            <li>
              若尚未安装连接器，先在仓库目录运行 <code>python -m pip install ./bridge</code>，可运行{' '}
              <code>rw-bridge doctor</code> 自检本机工具。
            </li>
            <li>在终端运行上方启动命令。</li>
            <li>看到「配对令牌」提示时粘贴凭证并回车。输入默认隐藏，切勿将令牌拼进命令行参数。</li>
          </ol>
        </div>
      </Dialog>
    );
  return (
    <Dialog
      size={settings ? 'medium' : 'compact'}
      title={
        pair
          ? '生成本机编码连接器配对凭证'
          : settings
            ? '修改本机编码连接器设置'
            : '撤销本机编码连接器凭证？'
      }
      onClose={close}
      busy={busy}
      footer={
        <>
          {(error || blocked) && (
            <div id={blockId} role="alert" className={'w-full ' + alertStyle}>
              {error || blocked}
            </div>
          )}
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            variant={mode === 'revoke' ? 'danger' : 'primary'}
            aria-describedby={blocked ? blockId : undefined}
            disabled={busy || !!blocked}
            onClick={save}
          >
            {busy ? '正在提交…' : pair ? '生成配对凭证' : settings ? '保存设置' : '确认撤销凭证'}
          </Button>
        </>
      }
    >
      <div className={fields}>
        {pair && (
          <div className={warning}>
            配对凭证仅在生成后展示一次，服务端仅保存不可逆摘要。请勿将凭证粘贴进代码仓库或聊天正文。
          </div>
        )}
        {mode === 'revoke' ? (
          <div>
            撤销后「{b?.label}
            」将立即断开连接，原凭证永久失效且不可恢复。历史实验代码快照与榜单记录完整保留，后续可随时重新配对。
          </div>
        ) : (
          <>
            <label className="mb-0 grid gap-1">
              连接器名称
              <input
                id={blockId + '-name'}
                aria-invalid={invalid}
                aria-describedby={invalid ? blockId + '-invalid' : undefined}
                maxLength={100}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            {invalid && (
              <span id={blockId + '-invalid'} role="alert" className={alertStyle}>
                请填写连接器名称（1 至 100 字）。
              </span>
            )}
            {settings && b && (
              <>
                <AgentSelect
                  bridge={b}
                  value={agent}
                  onChange={setAgent}
                  settings
                  label="默认外部编程智能体"
                />
                {limits.inputs}
                <div className={hint}>
                  16 GB 内存笔记本建议保持 1，空余内存充足或 32 GB 以上机型可调至 2–3
                  实现跨系列并行（同系列始终互斥）。
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
export function CodingBridgePanel({
  data,
  error,
  refresh,
}: {
  data: BridgeStatus | null;
  error: string;
  refresh: () => void;
}) {
  const [mode, show] = useState<Mode>();
  const id = useId(),
    loaded = !!data,
    location = useLocation();
  useEffect(() => {
    if (location.hash === '#coding-bridge')
      document.getElementById('coding-bridge')?.scrollIntoView?.({ block: 'start' });
  }, [location.hash, loaded]);
  const b = data?.bridge,
    waiting = !b?.online && b?.status === 'pairing';
  const StatusIcon = b?.online ? CircleCheck : waiting ? Clock : CircleAlert;
  const reason =
    data?.active_acp_count || data?.active_delegations?.length
      ? '当前存在进行中的协同编码委派，请先停止全部在途委派后再撤销凭证。'
      : '';
  return (
    <section
      id="coding-bridge"
      aria-label="本机编码连接器"
      className={
        'card max-md:[&_button]:min-h-9 scroll-mt-3 rounded-xl border border-line bg-white p-5 max-md:p-4 ' +
        fields
      }
    >
      <div>
        <h2 className="m-0 mb-1 text-base font-semibold">本机编码连接器</h2>
        <div className={hint}>
          将电脑上已订阅的 Antigravity / Codex
          安全接入实验专属代码区，一切编程与看差异保留在本机工具中完成。
        </div>
      </div>
      {error ? (
        <div
          role="alert"
          className={
            row +
            ' justify-between rounded-[10px] border border-[#efd1c6] bg-[#fff1ec] px-3.5 py-3 ' +
            alertStyle
          }
        >
          无法读取本机编码连接器状态，请检查服务后重试。
          <Button compact variant="secondary" onClick={refresh}>
            <RefreshCw aria-hidden="true" size={14} />
            重试
          </Button>
        </div>
      ) : !data ? (
        <div role="status" className="h-24 rounded-xl bg-canvas p-4 motion-safe:animate-pulse">
          正在获取连接状态…
        </div>
      ) : !data.feature_enabled ? (
        <div className={hint}>当前部署已停用外部编程智能体连接功能，原有实验引擎不受影响。</div>
      ) : !b ? (
        <div className="grid gap-2.5 rounded-[10px] border border-line bg-canvas px-3.5 py-3">
          <strong>尚未配对本机编码连接器</strong>
          <div className="text-control">
            在自己电脑启动本机编码连接器后，可直连本机已登录的 Antigravity / Codex
            参与实验裁判与候选代码编写。
          </div>
          <div className={row}>
            <Button compact variant="secondary" className="max-md:min-h-9" onClick={() => show('pair')}>
              <Link2 aria-hidden="true" size={15} />
              生成配对凭证
            </Button>
            <span className={hint}>单实例同一时刻仅绑定 1 台本机连接器</span>
          </div>
        </div>
      ) : (
        <>
          <div className={row + ' justify-between'}>
            <div className={row + ' min-w-0'}>
              <StatusPill tone={b.online ? 'success' : waiting ? 'warning' : 'neutral'}>
                <StatusIcon aria-hidden="true" size={13} className="mr-1" />
                {b.online ? '在线' : waiting ? '等待本机首次连接' : '离线'}
              </StatusPill>
              <strong className="min-w-0 text-sm">{b.label}</strong>
              <code className={hint}>{b.token_prefix}…</code>
            </div>
            <div className={row}>
              <Button compact variant="secondary" onClick={() => show('settings')}>
                <SlidersHorizontal aria-hidden="true" size={14} />
                修改设置
              </Button>
              <Button
                compact
                variant="danger"
                aria-describedby={reason ? id : undefined}
                disabled={!!reason}
                onClick={() => show('revoke')}
              >
                撤销凭证
              </Button>
            </div>
          </div>
          {reason && (
            <span className={hint} id={id}>
              {reason}
            </span>
          )}
          {!b.online && (
            <div className={warning}>
              {waiting
                ? '已生成配对凭证，等待本机上线。请在电脑终端运行下方命令，出现「配对令牌」提示后粘贴凭证并回车。忘记凭证可撤销后重新生成。'
                : '连接器当前离线（最近心跳 ' +
                  seen(b.last_seen_at) +
                  '）。已中断的委派不会在重连后自动续跑，请在本机终端重新启动。'}
              <CopyLine text={start} />
            </div>
          )}
          <dl className="m-0 grid divide-y divide-line [&>div]:grid [&>div]:gap-2 [&>div]:py-2.5 md:[&>div]:grid-cols-[140px_minmax(0,1fr)] [&_dt]:text-control [&_dd]:m-0 [&_dd]:min-w-0">
            <div>
              <dt>本机与隔离目录</dt>
              <dd>
                {waiting
                  ? '—（等待上线汇报）'
                  : (b.host_name || '—') + ' · ' + (b.workspace_root_hint || '—')}
              </dd>
            </div>
            <div>
              <dt>已检出直连工具</dt>
              <dd className={row}>
                {waiting
                  ? '等待本机连接器上线后自动检出'
                  : agents.map((a) => {
                      const version = b.capabilities?.agents?.[a]?.version;
                      return (
                        <span className={row} key={a}>
                          <StatusPill tone={available(b, a) ? 'success' : 'neutral'}>
                            {agentLabel(a)} {available(b, a) ? '可用' : '未就绪'}
                          </StatusPill>
                          <span className={hint}>
                            {typeof version === 'string' && version
                              ? a === 'codex' && !available(b, a)
                                ? '已检出本机版本 ' + version + '，尚未安装直连适配组件'
                                : '版本 ' + version
                              : available(b, a)
                                ? '版本未上报'
                                : '本机尚未检出'}
                          </span>
                        </span>
                      );
                    })}
              </dd>
            </div>
            <div>
              <dt>运行与并发护栏</dt>
              <dd className="tabular-nums">
                默认工具 {agentLabel(b.default_agent)} · 单次超时 {b.default_timeout_seconds} 秒 ·
                澄清熔断 {b.max_auto_clarify_rounds} 轮 · 最大同时编码 {data.active_acp_count} /{' '}
                {b.max_concurrent_acp}（16 GB 单机默认 1）
                {b.capabilities?.auto_approve === true && ' · 权限模式：宿主机自动放行'}
              </dd>
            </div>
          </dl>
          {reason && (
            <div className="max-h-60 overflow-auto border-t border-line pt-3">
              <strong>
                当前活跃协同编码委派（{data.active_delegations.length} / {b.max_concurrent_acp}）
              </strong>
              {data.active_delegations.map((d) => (
                <div className={row + ' py-2'} key={d.id}>
                  <StatusPill
                    tone={
                      [
                        'awaiting_permission',
                        'awaiting_user_clarification',
                        'awaiting_approval',
                      ].includes(d.status)
                        ? 'warning'
                        : 'success'
                    }
                  >
                    {statusText[d.status] ?? '进行中'}
                  </StatusPill>
                  <span className="min-w-0">
                    {roleLabel(d.repo_role)} · {agentLabel(d.agent_kind)} · 系列 {d.series_id}
                  </span>
                  <Link className="ml-auto text-brand" to={experimentUrl(d)}>
                    前往实验 ↗
                  </Link>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {mode && data?.feature_enabled && (
        <ManageDialog
          mode={mode}
          data={data}
          reason={reason}
          close={() => show(undefined)}
          refresh={refresh}
        />
      )}
    </section>
  );
}
