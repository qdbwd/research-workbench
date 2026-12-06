import { Button } from '../../shared/ui/Button';
import type { ComposerSession, ComposerState } from './drafts/session';
import { canReleasePending } from './drafts/store';

/** 保存过程保持安静，只有未收到回执或确认拒绝时才显示恢复入口。 */
export function ComposerRecovery({ state, session }: { state: ComposerState; session: ComposerSession }) {
  const pending = state.record?.pending;
  const needsInitialization = Boolean(state.initializationFailed);
  const canClose = pending ? canReleasePending(pending) : Boolean(state.error);
  const message = state.error || pending?.error || (pending?.state === 'not_accepted'
    ? '原请求未受理，输入已保留。' : needsInitialization ? '草稿尚未就绪，请重试。' : '尚未确认发送结果，原输入已保留。');
  if (state.record?.deleted) return <p role="status" className="mb-2 text-xs text-muted">该会话已删除。</p>;
  if (!pending && !state.error && !needsInitialization) return null;
  return <div role="status" className="mb-2 flex min-w-0 items-center gap-2 rounded-xl border border-[#eed7ab] bg-[#fef8ec] px-3 py-1.5 text-xs">
    <span className="min-w-0 flex-1 truncate" title={message}>
      {message}
    </span>
    {(needsInitialization || (pending && (pending.state !== 'rejected' || pending.uncertain))) &&
      <Button type="button" compact variant="secondary" disabled={state.busy}
        onClick={() => void (needsInitialization ? session.start() : session.retry())}>重试</Button>}
    {canClose && <Button type="button" compact className="button-quiet" disabled={state.busy}
      onClick={() => pending ? void session.releasePending() : session.clearError()}>关闭</Button>}
  </div>;
}
