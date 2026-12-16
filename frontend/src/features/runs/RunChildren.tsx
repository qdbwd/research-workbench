import { Button } from '../../shared/ui/Button';
import { DetailDialog } from '../../shared/ui/Workbench';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { Badge, ErrorBox, Markdown } from '../../shared/ui/components';

type ChildRun = {
  task_id: string;
  agent_name: string;
  task: string;
  status: string;
  answer: string;
  error: string | null;
  revision: number;
  last_event: number;
  cancel_requested: boolean;
  unsettled?: boolean;
};
type Instruction = { id: string; content: string; origin: string; status: string };
const openStates = ['queued', 'running', 'paused', 'waiting_input', 'waiting_children'];

function ChildBlock({ text, answer = false }: { text: string; answer?: boolean }) {
  const [expanded, toggle] = useState(false);
  const header = answer ? '子任务产出' : '委派任务说明';
  const height = answer ? 'max-h-[224px]' : 'max-h-[156px]';
  return (
    <div className="min-w-0 overflow-hidden rounded-[10px] border border-line">
      <div className="flex flex-wrap items-center justify-between gap-1 border-b border-line bg-white px-3 py-[7px] text-xs font-medium text-control">
        {header}
        {!expanded && '（定高局部滚动）'}
        <button
          type="button"
          aria-expanded={expanded}
          className="min-h-8 shrink-0 rounded-md px-2 text-xs text-brand hover:bg-canvas max-md:min-h-9"
          onClick={() => toggle((v) => !v)}
        >
          {expanded ? '收起为定高滚动' : '展开全高'}
        </button>
      </div>
      <div className="relative">
        <div
          role="region"
          aria-label={header}
          tabIndex={expanded ? undefined : 0}
          className={
            'min-w-0 px-3 py-2.5 text-[12.5px] leading-[1.65] [overflow-wrap:anywhere] [&_pre]:overflow-x-auto ' +
            (answer
              ? 'bg-white [&_.markdown]:text-[12.5px]'
              : 'child-task bg-canvas whitespace-pre-wrap') +
            (expanded
              ? ''
              : ' scrollbar-subtle overflow-y-auto overscroll-contain max-md:overscroll-auto ' +
                height)
          }
        >
          {answer ? <Markdown text={text} /> : text}
        </div>
        {!expanded && (
          <div
            aria-hidden="true"
            className={
              'pointer-events-none absolute right-1.5 bottom-0 left-0 h-[26px] bg-linear-to-b from-transparent ' +
              (answer ? 'to-white/80' : 'to-canvas/80')
            }
          />
        )}
      </div>
    </div>
  );
}

function ChildCard({ child, run, changed }: { child: ChildRun; run: Run; changed: () => void }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showInstructions, setShowInstructions] = useState(false);
  // 响应丢失时，重试同一正文仍用原身份；编辑正文才创建另一次请求。
  const request = useRef<{ message: string; key: string } | null>(null);
  const path = `/api/runs/${run.root_id}/children/${child.task_id}`;
  const instructions = useResource<Instruction[]>(
    showInstructions ? `${path}/instructions` : null,
    child.revision,
  );
  const editable =
    (child.unsettled ?? openStates.includes(child.status)) &&
    openStates.includes(run.status) &&
    !run.cancel_requested &&
    !child.cancel_requested;

  async function act(operation: 'instructions' | 'cancel') {
    setBusy(true);
    setError('');
    try {
      if (operation === 'instructions') {
        if (request.current?.message !== message)
          request.current = { message, key: crypto.randomUUID() };
        await send(`${path}/instructions`, { message, request_key: request.current.key });
        setMessage('');
        request.current = null;
      } else {
        await send(`${path}/cancel`, {});
      }
      changed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="child-run grid min-w-0 grid-cols-1 gap-2.5 [overflow-wrap:anywhere] border-t border-line py-4 first-of-type:border-t-0 [&_textarea]:w-full">
      <div className="row flex items-center gap-3 between justify-between wrap flex-wrap">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <strong className="font-mono text-[13.5px]">{child.agent_name}</strong>
          <Badge status={child.status} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DetailDialog className="max-md:[&>button]:min-h-9" title="已发送的补充要求" onOpenChange={setShowInstructions}>
            <ErrorBox message={instructions.error} />
            {instructions.loading && <p className="muted text-muted">正在读取…</p>}
            {instructions.data?.length === 0 && (
              <p className="muted text-muted">还没有追加要求。</p>
            )}
            {instructions.data?.map((entry) => (
              <div
                key={entry.id}
                className="child-instruction py-[0.6rem] [&>p]:whitespace-pre-wrap [&>p]:[overflow-wrap:anywhere]"
              >
                <span className="muted text-muted small text-xs">
                  {entry.origin === 'human' ? '你' : '主 Agent'} ·{' '}
                  {entry.status === 'applied' ? '已应用' : '等待安全点应用'}
                </span>
                <p>{entry.content}</p>
              </div>
            ))}
          </DetailDialog>
          {editable && (
            <Button
              variant="danger"
              compact
              type="button"
              disabled={busy}
              onClick={() => void act('cancel')}
            >
              取消这个子任务
            </Button>
          )}
          <Link className="button button-secondary button-compact max-md:min-h-9" to={`/runs/${child.task_id}`}>
            查看子任务详情 ↗
          </Link>
        </div>
      </div>
      <ChildBlock text={child.task} />
      {child.cancel_requested && openStates.includes(child.status) && (
        <p className="muted text-muted">正在停止这个子任务，保留已执行结果。</p>
      )}
      {child.error && <p className="muted text-muted small text-xs">{child.error}</p>}
      {child.answer && <ChildBlock answer text={child.answer} />}
      <ErrorBox message={error} />
      {editable && (
        <form
          className="rounded-lg bg-canvas p-3 text-[13px]"
          onSubmit={(event) => {
            event.preventDefault();
            void act('instructions');
          }}
        >
          <label>
            给这个子任务补充要求
            <textarea
              value={message}
              rows={2}
              maxLength={20000}
              disabled={busy}
              onChange={(event) => setMessage(event.target.value)}
            />
          </label>
          <p className="muted text-muted small text-xs">
            {run.status === 'paused'
              ? '补充会保存，整个任务仍保持暂停；继续后在安全点应用。'
              : '在下一安全点应用，不扩大工具权限或重置任务预算。'}
          </p>
          <div className="row flex items-center gap-3 wrap flex-wrap">
            <Button
              className="secondary button-secondary small text-xs"
              type="submit"
              disabled={busy || !message.trim()}
            >
              发送补充
            </Button>
          </div>
        </form>
      )}
    </article>
  );
}

/** 聊天与详情共用同一管理入口；结果、指令和状态都以服务端持久记录为准。 */
export function RunChildren({
  run,
  refreshKey,
  onChanged,
}: {
  run: Run;
  refreshKey: string | number;
  onChanged: () => void;
}) {
  const [version, setVersion] = useState(0);
  const result = useResource<ChildRun[]>(
    !run.parent_id && run.child_count ? `/api/runs/${run.root_id}/children` : null,
    `${refreshKey}:${version}`,
  );
  const progressing =
    result.data?.some((child) => ['queued', 'running'].includes(child.status)) ?? false;
  useEffect(() => {
    if (!progressing) return;
    const timer = window.setInterval(() => setVersion((n) => n + 1), 2000);
    return () => window.clearInterval(timer);
  }, [progressing]);
  function changed() {
    setVersion((n) => n + 1);
    onChanged();
  }
  if (!result.data?.length) return <ErrorBox message={result.error} />;
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <h2 className="m-0 text-base font-semibold">
        子任务协作{' '}
        <span className="font-normal text-muted tabular-nums">({result.data.length})</span>
      </h2>
      <p className="muted text-muted small text-xs">
        子 Agent 独立处理分工。长指令与长产出默认在各自区域内滚动，可按需展开全高。
      </p>
      <ErrorBox message={result.error} />
      {result.data.map((child) => (
        <ChildCard key={child.task_id} child={child} run={run} changed={changed} />
      ))}
    </section>
  );
}
