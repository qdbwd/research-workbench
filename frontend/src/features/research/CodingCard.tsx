import { useId, useState } from 'react';
import { CircleAlert, CircleCheck, Clock, ChevronDown, Send, ShieldCheck, Terminal } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { SystemLink, alertStyle, fields, hint, row, shortcut } from './CodingFields';
import {
  active,
  agentLabel,
  blocked,
  canSteer,
  delegationPath,
  permissionOption,
  roleLabel,
  statusText,
  useCodingWrite,
  type Action,
  type BridgeStatus,
  type Delegation,
  type Question,
} from './codingBridgeApi';
import { formatDurationSec, publishExperiment, type Detail } from './experimentApi';
import { profileName, useCatalog } from './runtimeContract';

export const pendingQuestion = (questions: Question[]) =>
  questions.find((q) => q.status === 'pending_auto' || q.status === 'awaiting_user');
export function applied(d: Delegation, s: Detail) {
  return (
    !!d.applied_experiment_id || (!!d.result_commit_sha && s.verifier_commit_sha === d.result_commit_sha)
  );
}
const round = (s: Detail, d: Delegation) =>
  s.leaderboard.find((r) => r.id === d.applied_experiment_id)?.iteration_no;
export function CodingHistory({ items, series: s }: { items: Delegation[]; series: Detail }) {
  const [open, set] = useState(false);
  if (!items.length) return null;
  return (
    <div className="min-w-0 border-t border-line pt-2 text-xs">
      <div className={row + ' justify-between'}>
        <button
          type="button"
          className={
            row + ' min-h-8 cursor-pointer rounded-lg bg-transparent text-control hover:bg-canvas'
          }
          aria-expanded={open}
          onClick={() => set(!open)}
        >
          <ChevronDown aria-hidden="true" size={14} className={open ? 'rotate-180' : ''} />
          协同编码留痕（{items.length} 条历史）
        </button>
        <span className={hint}>仅保留版本标识与摘要，代码差异请在本机 Git 或外部工具查看</span>
      </div>
      {open && (
        <div className="max-h-64 divide-y divide-line overflow-auto">
          {items.map((d) => (
            <div key={d.id} className={row + ' py-2 tabular-nums'}>
              <StatusPill>
                {d.applied_experiment_id
                  ? '已送评'
                  : applied(d, s)
                    ? '已采纳裁判'
                    : (statusText[d.status] ?? '已结束')}
              </StatusPill>
              <span>
                {roleLabel(d.repo_role)} · {agentLabel(d.agent_kind)} ·{' '}
                <code>{d.result_commit_sha?.slice(0, 8) ?? '—'}</code>
                {round(s, d) != null && ' · 已关联第 #' + round(s, d) + ' 轮'}
              </span>
              <span className={'ml-auto ' + hint}>
                {new Date(d.finished_at || d.created_at).toLocaleString('zh-CN')} · 自动澄清{' '}
                {d.used_auto_clarify_rounds} 轮
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
type Props = {
  job: Delegation;
  questions: Question[];
  status: BridgeStatus;
  reason: string;
  version: number;
  refresh: () => void;
  onConflict?: () => void;
  reasonId?: string;
  series?: Detail;
  retry?: (d: Delegation) => void;
  open?: () => void;
  secondary?: boolean;
  unavailable?: string;
};
// 聊天只提示收卷结果，采纳和送评仍在实验页核对并提交。
function HandoffCard({ job, open }: { job: Delegation; open: () => void }) {
  const verifier = job.repo_role === 'verifier';
  const label = verifier ? '外部编码 · 待采纳裁判' : '外部编码 · 待提交评测';
  return (
    <article
      aria-label={label}
      className="grid min-w-0 gap-1 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3 py-2 text-xs text-control"
    >
      <div className={row}>
        <StatusPill tone="success">
          <CircleCheck size={13} aria-hidden="true" className="mr-1" />
          {label}
        </StatusPill>
        <code className="font-mono">{job.result_commit_sha?.slice(0, 8)}</code>
        <button
          type="button"
          className="ml-auto min-h-8 cursor-pointer bg-transparent text-brand max-md:min-h-9"
          onClick={open}
        >
          {verifier ? '前往实验页采纳 ↗' : '前往实验页提交评测 ↗'}
        </button>
      </div>
      <span className="line-clamp-2 [overflow-wrap:anywhere]">
        {job.result_summary?.trim() || '本机工具未提供摘要'}
      </span>
    </article>
  );
}
export function CodingCard(props: Props) {
  if (props.open && props.job.status === 'completed')
    return <HandoffCard job={props.job} open={props.open} />;
  const q = pendingQuestion(props.questions),
    d = props.job;
  // 待确认动作、问题发生变化时，旧答复和未决写请求不能带到下一轮。
  return <ReplyDraft key={JSON.stringify([d.id, q?.id, d.pending_permission?.id])} {...props} />;
}
// 试答转人工拍板时沿用同一个问题的草稿，其他交互与写错误仅属于当前阶段。
function ReplyDraft(props: Props) {
  const [answer, setAnswer] = useState('');
  return <Card key={props.job.status} {...props} answer={answer} setAnswer={setAnswer} />;
}
function Card({
  job: d,
  questions,
  status,
  reason,
  version,
  refresh,
  onConflict,
  reasonId,
  answer,
  setAnswer,
  series: s,
  retry,
  open,
  secondary,
  unavailable,
}: Props & { answer: string; setAnswer: (value: string) => void }) {
  const id = useId(),
    catalog = useCatalog();
  const { write, error, busy } = useCodingWrite(refresh, { onConflict });
  const [expanded, expand] = useState(false),
    [override, take] = useState(false);
  const [hypothesis, setHypothesis] = useState('');
  const [confirm, setConfirm] = useState<'cancel' | 'discard' | null>(null);
  const [steering, steer] = useState(false),
    [notice, setNotice] = useState('');
  const [invalid, check] = useState(false);
  const q = pendingQuestion(questions),
    auto = q?.status === 'pending_auto',
    chat = !!open;
  const path = delegationPath(d),
    agent = agentLabel(d.agent_kind),
    role = roleLabel(d.repo_role);
  const approval = d.status === 'awaiting_approval',
    permission = d.status === 'awaiting_permission',
    done = d.status === 'completed';
  const verifier = d.repo_role === 'verifier',
    passed = d.preflight_status === 'passed',
    sent = !!d.applied_experiment_id;
  const working = active(d),
    running = working && !permission && !q;
  const options = d.pending_permission?.options ?? [];
  const allow = permissionOption(options, 'allow');
  const urgent = approval || permission || (!!q && !auto);
  const locked =
    reason ||
    (approval
      ? s?.auto_loop_config.enabled
        ? '请先结束自动迭代。'
        : blocked(status, d.agent_kind)
      : '');
  const restart = reason || (s?.auto_loop_config.enabled ? '请先停止自动迭代。' : blocked(status));
  const address = reasonId ?? (reason ? id + '-reason' : undefined);
  const disable = { disabled: busy || !!reason, 'aria-describedby': address };
  const primary = secondary ? 'secondary' : 'primary';
  async function act(action: Exclude<Action, 'steer'>) {
    if (reason || busy || (action === 'approve' && locked)) return;
    const result = await write('action', path, {
      action,
      ...(['approve', 'apply_verifier', 'submit_experiment'].includes(action) && {
        expected_control_version: version,
      }),
      ...(action === 'submit_experiment' &&
        hypothesis.trim() && { hypothesis_delta: hypothesis.trim() }),
    });
    if (!result) return;
    if (action === 'apply_verifier' || action === 'submit_experiment')
      publishExperiment({
        task_id: d.task_id,
        branch_id: d.branch_id,
        series_id: d.series_id,
        status: action,
      });
  }
  const answerInvalid = !answer.trim() || answer.trim().length > 8000;
  const replyProps = {
    ...disable,
    id: id + '-reply',
    maxLength: 8000,
    value: answer,
    'aria-invalid': invalid && answerInvalid,
    'aria-describedby': invalid && answerInvalid ? id + '-empty' : address,
  };
  async function respond() {
    if (reason || !q || busy) return;
    check(true);
    if (answerInvalid) {
      document.getElementById(id + '-reply')?.focus();
      return;
    }
    if (
      await write('answer', path + '/clarifications/' + encodeURIComponent(q.id), {
        answer: answer.trim(),
      })
    ) {
      check(false);
      setAnswer('');
    }
  }
  function resolve(decision: 'allow' | 'deny') {
    const option_id = permissionOption(options, decision)?.optionId;
    if (!reason && (decision === 'deny' || option_id))
      void write('permission', path, { decision, ...(option_id && { option_id }) });
  }
  const label = auto
    ? (chat ? '外部编码 · ' : '') + '主助手试答中'
    : q
      ? (chat ? '外部编码 · ' : '') + '待你拍板'
      : chat
        ? approval
          ? '待批准外部编码'
          : permission
            ? '外部编码 · 待确认动作'
            : d.status === 'running'
              ? '外部编码中'
              : statusText[d.status]
        : done
          ? sent
            ? '已送入断网评测'
            : !passed
              ? '安全准入未通过'
              : verifier
                ? '准入通过 · 待采纳裁判'
                : '准入通过 · 待提交评测'
          : statusText[d.status];
  const tone = urgent
    ? 'warning'
    : done
      ? passed
        ? 'success'
        : 'danger'
      : working
        ? 'success'
        : 'warning';
  const Icon = auto
    ? Clock
    : done && passed
      ? CircleCheck
      : permission || q || done || (!working && !approval)
        ? CircleAlert
        : Terminal;
  const colors = urgent
    ? 'border-[#eed7ab] bg-[#fef8ec]'
    : working || (done && !sent)
      ? working || passed
        ? 'border-[#cde0d8] bg-[#eef5f2]'
        : 'border-[#efd1c6] bg-[#fff1ec]'
      : 'border-line bg-canvas';
  const title = done
    ? (verifier ? '裁判改动快照 ' : '改动快照 ') + (d.result_commit_sha?.slice(0, 8) || '—')
    : chat
      ? q
        ? agent + '（第 ' + q.round_no + ' 轮澄清）'
        : role + ' · ' + agent
      : (approval ? '研发主助手提议' : '外部协同编码') + ' · ' + role + '（' + agent + '）';
  const noSteer = !canSteer(d) ? '准备目录、建立会话与收卷期间暂不可发补充指示。' : '';
  const stop = (
    <Button compact variant="danger" {...disable} onClick={() => setConfirm('cancel')}>
      停止编码
    </Button>
  );
  const startAgain = (text: string) => (
    <Button
      compact
      variant="secondary"
      disabled={busy || !!restart}
      aria-describedby={address ?? (restart ? id + '-restart' : undefined)}
      onClick={() => retry?.(d)}
    >
      {text}
    </Button>
  );
  const approvalReason = locked && !reason ? locked : '';
  const parent = s?.leaderboard.find((r) => r.id === d.parent_experiment_id);
  const submitted = s && round(s, d);
  const canDiscard = done && !sent && s && s.verifier_commit_sha !== d.result_commit_sha;
  const adoptionBlock =
    reason || (s?.auto_loop_config.enabled ? '请先停止自动迭代。' : !verifier ? unavailable : '');
  return (
    <article
      aria-label={label}
      className={
        'grid min-w-0 max-md:[&_button]:min-h-9 border text-control [overflow-wrap:anywhere] ' +
        colors +
        (chat
          ? ' rounded-xl gap-1.5 px-3 py-2.5 text-xs'
          : ' rounded-[10px] gap-2.5 px-3.5 py-3 text-[12.5px]')
      }
    >
      <div className={row + ' justify-between'}>
        <div className={row + ' min-w-0'}>
          <StatusPill tone={tone}>
            <Icon aria-hidden="true" size={13} className="mr-1" />
            {label}
          </StatusPill>
          <strong className="min-w-0 text-ink">{title}</strong>
          {!chat && approval && (
            <span className={hint}>
              超时上限 {d.timeout_seconds} 秒 · 澄清熔断 {d.max_auto_clarify_rounds} 轮
            </span>
          )}
          {working && !permission && (!chat || running) && (
            <span className={hint + ' tabular-nums'}>
              {q ? '第 ' + q.round_no + ' 轮澄清 · ' : ''}已自动澄清 {d.used_auto_clarify_rounds} /{' '}
              {d.max_auto_clarify_rounds} 轮{!chat && ' · 上限 ' + d.timeout_seconds + ' 秒'}
            </span>
          )}
          {done && !sent && (
            <span className={hint}>
              来源 {agent} · 共 {d.result_files_manifest.length} 个文件
              {d.started_at &&
                d.finished_at &&
                ' · 耗时 ' +
                  formatDurationSec(
                    Math.max(
                      0,
                      Math.round((Date.parse(d.finished_at) - Date.parse(d.started_at)) / 1000),
                    ),
                  )}
            </span>
          )}
        </div>
        <div className={row}>
          {sent && startAgain('发起下一轮协同编码')}
          {auto && (
            <Button compact variant="secondary" {...disable} onClick={() => take(!override)}>
              {override ? '收起抢答' : chat ? '亲自答复' : '人工接管 · 亲自答复'}
            </Button>
          )}
          {!chat && !!questions.length && (
            <Button
              compact
              variant="secondary"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {expanded ? '收起历史澄清' : '查看全部澄清（' + questions.length + '）'}
            </Button>
          )}
          {chat ? (
            <button
              type="button"
              className="min-h-8 cursor-pointer bg-transparent text-brand"
              onClick={open}
            >
              {q ? '完整记录' : approval ? '查看实验' : '查看详情'} ↗
            </button>
          ) : (
            running && (
              <Button
                compact
                variant="secondary"
                disabled={busy || !!reason || !!noSteer}
                aria-describedby={address ?? (noSteer ? id + '-steer' : undefined)}
                onClick={() => steer(true)}
              >
                补充指示
              </Button>
            )
          )}
          {working && (!chat || running) && stop}
        </div>
      </div>
      {reason && !reasonId && (
        <div id={address} className={hint}>
          {reason}
        </div>
      )}
      {expanded && (
        <div className="max-h-48 overflow-auto border-t border-line pt-2 text-xs">
          {questions.map((item) => (
            <div className="mb-1" key={item.id}>
              第 {item.round_no} 轮 ·{' '}
              {item.responder === 'research_agent'
                ? '主助手已自动答复'
                : item.routing === 'user_override'
                  ? '人工抢答'
                  : item.answer
                    ? '人工答复'
                    : '等待答复'}{' '}
              · {item.question}
              {item.answer && <div className={hint}>答复 · {item.answer}</div>}
            </div>
          ))}
        </div>
      )}
      {approval && (
        <>
          <div className="max-h-32 overflow-auto whitespace-pre-wrap">
            {chat
              ? '研发主助手提议由 ' + agent + ' 编写（上限 ' + d.timeout_seconds + ' 秒） · '
              : '提议目标 · '}
            {d.goal}
          </div>
          {!chat && (
            <div className={hint}>
              {parent && '基于历史 #' + parent.iteration_no + ' 继续优化。'}
              {verifier ? '仅操作本系列评测裁判区。' : '工作区与已锁定裁判和隐藏评测集物理隔离。'}
            </div>
          )}
          <div className={row}>
            <Button
              compact
              variant={primary}
              disabled={!!locked || busy}
              aria-describedby={address ?? (approvalReason ? id + '-approval' : undefined)}
              onClick={() => act('approve')}
            >
              批准委派
            </Button>
            <Button compact variant="danger" {...disable} onClick={() => act('reject')}>
              {chat ? '驳回' : '驳回提案'}
            </Button>
          </div>
          {approvalReason && (
            <span id={id + '-approval'}>
              {approvalReason} {!s?.auto_loop_config.enabled && <SystemLink />}
            </span>
          )}
        </>
      )}
      {q && (
        <>
          <strong
            className={
              'max-h-32 overflow-auto whitespace-pre-wrap text-ink ' +
              (chat ? '' : 'border-t border-line pt-2.5')
            }
          >
            {q.question}
          </strong>
          {q.context_hint && <span className="max-h-24 overflow-auto">{q.context_hint}</span>}
          {auto && (
            <span className={hint}>研发主助手正在只读查阅研究资料自动试答，你可以随时抢答。</span>
          )}
          {(!auto || override) && (
            <>
              <div
                className={
                  chat ? 'flex min-w-0 items-center gap-2' : 'grid min-w-0 justify-items-start gap-2'
                }
              >
                {chat ? (
                  <input
                    {...replyProps}
                    className="min-w-0 flex-1"
                    aria-label={auto ? '人工抢答内容' : '双向澄清拍板答复'}
                    placeholder={
                      reason && !reasonId
                        ? '当前分支为只读'
                        : auto
                          ? '直接输入答复接管本轮提问…'
                          : '输入拍板答复直接回传…'
                    }
                    onChange={(e) => setAnswer(e.target.value)}
                    onKeyDown={(e) => shortcut(e, respond, true)}
                  />
                ) : (
                  <label className="mb-0 grid w-full min-w-0 gap-1">
                    {auto ? '人工抢答内容' : '你的拍板答复'}（支持 Ctrl+Enter 发送）
                    <textarea
                      rows={3}
                      {...replyProps}
                      onChange={(e) => setAnswer(e.target.value)}
                      onKeyDown={(e) => shortcut(e, respond)}
                    />
                  </label>
                )}
                <Button className="shrink-0" compact variant={primary} {...disable} onClick={respond}>
                  <Send aria-hidden="true" size={14} />
                  {auto
                    ? chat
                      ? '抢答回传'
                      : '立即以人工答复回传'
                    : chat
                      ? '发送答复'
                      : '发送答复并继续编码'}
                </Button>
              </div>
              {invalid && answerInvalid && (
                <span role="alert" id={id + '-empty'} className={alertStyle}>
                  请先输入明确的答复内容再发送。
                </span>
              )}
            </>
          )}
        </>
      )}
      {permission && (
        <>
          <div>
            申请在本机隔离目录执行 · <code>{d.pending_permission?.title || '未提供动作说明'}</code>
          </div>
          <div className={row}>
            <Button
              compact
              variant={primary}
              disabled={!!reason || busy || !allow}
              aria-describedby={address ?? (!allow ? id + '-missing' : undefined)}
              onClick={() => resolve('allow')}
            >
              {allow?.kind === 'allow_always' ? '始终允许该动作' : chat ? '允许本次' : '允许本次执行'}
            </Button>
            <Button compact variant="danger" {...disable} onClick={() => resolve('deny')}>
              {permissionOption(options, 'deny')?.kind === 'reject_always'
                ? '始终拒绝该动作'
                : chat
                  ? '拒绝该动作'
                  : '拒绝该动作（继续编码）'}
            </Button>
            {!allow && <span id={id + '-missing'}>工具未提供可用的允许选项。</span>}
          </div>
        </>
      )}
      {running &&
        (chat ? (
          <span className={hint}>
            {canSteer(d)
              ? '输入框保持可用，可继续讨论或前往实验页补充指示。'
              : '输入框保持可用，可继续讨论。'}
          </span>
        ) : (
          <>
            <div className="max-h-36 overflow-auto whitespace-pre-wrap">目标 · {d.goal}</div>
            <div className={hint}>
              {verifier
                ? '仅操作评测裁判区，锁定前请审阅采纳。'
                : '当前工作区已与已锁定裁判及隐藏评测数据物理隔离。'}
              {d.workspace_path_hint && <code>{d.workspace_path_hint}</code>}{' '}
              <span id={id + '-steer'}>{noSteer}</span>
            </div>
          </>
        ))}
      {done &&
        s &&
        (sent ? (
          <div>
            已记入留痕，请在下方指标榜单查看{submitted != null ? '第 #' + submitted + ' 轮' : ''}
            断网评测进度。
          </div>
        ) : (
          <>
            {passed ? (
              <>
                <div className="max-h-32 overflow-auto border-t border-[#cde0d8] pt-2.5">
                  <strong>一句话改动摘要</strong> · {d.result_summary || '本机工具未提供摘要'}
                </div>
                <div className={hint + ' max-h-20 overflow-auto'}>
                  涉及文件 · {d.result_files_manifest.map((f) => f.path).join(' · ')}
                  （查看差异请用本机工具）
                </div>
                {!verifier && (
                  <label className="mb-0 grid gap-1">
                    入榜假设摘要（可选，留空沿用本次编码目标）
                    <input
                      placeholder="用一句话概括本轮单变量假设改动…"
                      maxLength={6000}
                      value={hypothesis}
                      {...disable}
                      onChange={(e) => setHypothesis(e.target.value)}
                    />
                  </label>
                )}
              </>
            ) : (
              <div className={alertStyle}>
                拦截原因 · {d.preflight_error || '未通过安全准入，请在本机检查交卷文件。'}
              </div>
            )}
            <div className={row}>
              {passed && (
                <Button
                  compact
                  variant={primary}
                  disabled={busy || !!adoptionBlock}
                  aria-describedby={address ?? (adoptionBlock ? id + '-adopt' : undefined)}
                  onClick={() => act(verifier ? 'apply_verifier' : 'submit_experiment')}
                >
                  <ShieldCheck aria-hidden="true" size={14} />
                  {verifier
                    ? '采纳为本系列评测裁判'
                    : '提交断网评测（' + profileName(catalog, s.runtime_profile) + '）'}
                </Button>
              )}
              {startAgain(passed ? '补充意见再改' : '说明问题重新委派')}
              {canDiscard && (
                <Button type="button" variant="subtleDanger" compact {...disable}
                  onClick={() => setConfirm('discard')}>作废本次交卷</Button>
              )}
            </div>
            {passed && adoptionBlock && !reason && <span id={id + '-adopt'}>{adoptionBlock}</span>}
          </>
        ))}
      {!working && !approval && !done && (
        <>
          <div>
            {d.stop_reason?.replace(/codex-acp/gi, 'Codex').replace(/ACP/g, '编程工具') ||
              (d.status === 'timed_out'
                ? '已超过本次编码的时间上限。'
                : d.status === 'failed'
                  ? '本机工具未正常完成，请检查工具后再试。'
                  : d.status === 'cancelled'
                    ? '本次协同编码已停止。'
                    : '本机连接断开或服务已重启。')}{' '}
            {d.status === 'interrupted' && '重连后不会自动续跑。'}历史榜单与代码快照不受影响。
          </div>
          <div>{startAgain('重新发起协同编码')}</div>
        </>
      )}
      {restart && !reason && !working && !approval && (
        <div id={id + '-restart'}>
          {restart} {!s?.auto_loop_config.enabled && <SystemLink />}
        </div>
      )}
      {!steering && error && (
        <span className={alertStyle} role="alert">
          {error}
        </span>
      )}
      {notice && running && <span role="status">{notice}</span>}
      {confirm && (confirm === 'cancel' ? working : canDiscard) && (
        <Dialog confirmation title={confirm === 'cancel' ? '停止外部协同编码？' : '作废本次交卷？'}
          busy={busy} onClose={() => setConfirm(null)} footer={<>
            <Button compact variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>取消</Button>
            <Button compact variant="danger" {...disable} onClick={async () => {
              await act(confirm);
              setConfirm(null);
            }}>{confirm === 'cancel'
              ? (busy ? '停止中…' : '确认停止编码')
              : (busy ? '作废中…' : '确认作废交卷')}</Button>
          </>}>
          {confirm === 'cancel' ? <p>确认中止正在进行的外部编程任务？</p>
            : <p>确认作废改动快照 <code>{d.result_commit_sha?.slice(0, 8) || '当前交卷'}</code>？</p>}
          {d.goal?.trim() && <div className="max-h-28 shrink-0 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{d.goal}</div>}
          <p className="rounded-lg border border-line bg-canvas px-3 py-2">
            {confirm === 'cancel' ? '本轮尚未交卷的代码改动将会丢失。历史榜单记录与已保存快照不受影响。'
              : '作废后本次交卷将不再提交评测或采纳。历史实验榜单与已有工作区快照保持不变。'}
          </p>
          {reason && <p className="text-danger">{reason}</p>}
        </Dialog>
      )}
      {steering && running && (
        <SteerDialog
          path={path}
          reason={reason || noSteer}
          refresh={refresh}
          onConflict={onConflict}
          close={() => steer(false)}
          sent={() => {
            steer(false);
            setNotice('补充指示已排队发送至外部编程智能体。');
          }}
        />
      )}
    </article>
  );
}

function SteerDialog({
  path,
  reason,
  refresh,
  onConflict,
  close,
  sent,
}: Pick<Props, 'reason' | 'refresh' | 'onConflict'> & {
  path: string;
  close: () => void;
  sent: () => void;
}) {
  const id = useId();
  const [message, setMessage] = useState(''),
    [invalid, check] = useState(false);
  const { write, error, busy } = useCodingWrite(refresh, { onConflict });
  const empty = invalid && !message.trim();
  async function submit() {
    if (reason || busy) return;
    check(true);
    if (!message.trim()) {
      document.getElementById(id)?.focus();
      return;
    }
    if (await write('action', path, { action: 'steer', message: message.trim() })) sent();
  }
  return (
    <Dialog
      size="compact"
      title="发送补充指示（人工接管）"
      busy={busy}
      onClose={close}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            disabled={busy || !!reason}
            aria-describedby={reason ? id + '-error' : undefined}
            onClick={submit}
          >
            发送补充指示
          </Button>
        </>
      }
    >
      <div className={fields}>
        补充指示会按顺序送达当前运行中的外部编程智能体，无需先终止整轮任务。
        <label className="mb-0 grid gap-1">
          补充研究指示（支持 Ctrl+Enter 发送）
          <textarea
            rows={4}
            maxLength={6000}
            value={message}
            id={id}
            aria-invalid={empty}
            aria-describedby={empty ? id + '-error' : undefined}
            disabled={busy || !!reason}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => shortcut(e, submit)}
          />
        </label>
        {(empty || error || reason) && (
          <span id={id + '-error'} role="alert" className={alertStyle}>
            {reason || (empty ? '请填写补充研究指示内容。' : error)}
          </span>
        )}
      </div>
    </Dialog>
  );
}
