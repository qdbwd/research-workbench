import { useEffect, useRef, useState } from 'react';
import { api, messageOf, send, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { useBackgroundDeletions } from './BackgroundDeletions';
import { removeConversationDraft } from './drafts/session';

type Preview = {
  title: string;
  state: string;
  version: string;
  eligible: boolean;
  blockers: string[];
  counts: { unpublished_drafts?: number; exclusive_temp_sources?: number };
  active_run_ids?: string[];
  has_hard_blockers?: boolean;
};
function blockerText(reason: string) {
  if (reason.includes('unknown') || reason.includes('ledger_unavailable'))
    return '有执行结果尚未核实，需先完成核对。';
  if (reason.includes('run_cleanup_in_progress'))
    return '该会话的运行详情正在清理，请稍后重新预览。';
  if (reason.includes('unconsumed')) return '有子任务结果尚未交接完成。';
  if (reason.includes('snapshot_used')) return '有其他会话仍引用这里的恢复数据，暂时不能删除。';
  return '仍有执行状态需要处理，请稍后重新预览。';
}

function hardBlocked(preview: Preview) {
  return preview.has_hard_blockers ?? (!preview.eligible && !preview.active_run_ids?.length);
}

function waitForStopPoll(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 350);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function stopAndPreview(path: string, active: string[], signal: AbortSignal) {
  for (const id of active) {
    signal.throwIfAborted();
    await send('/api/runs/' + encodeURIComponent(id) + '/cancel', {}, 'POST', signal);
  }
  const started = Date.now();
  while (true) {
    signal.throwIfAborted();
    const latest = await api<Preview>(path, { signal });
    signal.throwIfAborted();
    if (hardBlocked(latest)) throw new Error('任务停止后仍有操作待核对，请重新预览。');
    if (latest.eligible) return latest;
    if (latest.active_run_ids?.some((id) => !active.includes(id))) {
      throw new Error('有新的任务开始执行，请重新预览。');
    }
    if (Date.now() - started >= 15_000) throw new Error('任务仍在停止，请稍后重新预览。');
    await waitForStopPoll(signal);
  }
}

export function DeleteConversationDialog({
  conversationId,
  onClose,
  onDeleted,
}: {
  conversationId: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { refresh } = useWorkspace();
  const { track } = useBackgroundDeletions();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const base = `/api/conversations/${conversationId}`;
  const result = useResource<Preview>(base + '/deletion-preview', tick);
  const preview = result.data;
  const active = preview?.active_run_ids ?? [];
  const blocked = preview ? hardBlocked(preview) : false;
  const stopping = active.length > 0 && !blocked;
  const drafts = preview?.counts.unpublished_drafts ?? 0;
  const sources = preview?.counts.exclusive_temp_sources ?? 0;
  return (
    <Dialog
      title="删除会话"
      busy={busy}
      confirmation
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" compact disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="danger"
            compact
            className="min-h-8 border-[#a03e36] bg-[#a03e36] text-white hover:not-disabled:border-[#8b342d] hover:not-disabled:bg-[#8b342d] hover:not-disabled:text-white"
            disabled={busy || result.loading || (!preview?.eligible && !stopping) || preview?.state !== 'active'}
            onClick={async () => {
              if (!preview || operation.current) return;
              const controller = new AbortController();
              operation.current = controller;
              const { signal } = controller;
              setBusy(true);
              setError('');
              try {
                const latest = stopping ? await stopAndPreview(base + '/deletion-preview', active, signal) : preview;
                signal.throwIfAborted();
                const job = await send<{ status: string }>(
                  base,
                  { expected_version: latest.version },
                  'DELETE',
                  signal,
                );
                signal.throwIfAborted();
                if (job.status !== 'completed') track(conversationId);
                // 删除已被接受；本地存储故障不能冒充服务端删除失败。
                // 仍打开的会话会在聚焦/再次读取时核对 404 并清除本地旧输入。
                await removeConversationDraft(conversationId).catch(() => {});
                signal.throwIfAborted();
                refresh();
                onDeleted();
              } catch (failure) {
                if (!signal.aborted) {
                  setError(messageOf(failure));
                  setTick((n) => n + 1);
                }
              } finally {
                if (!signal.aborted) {
                  operation.current = null;
                  setBusy(false);
                }
              }
            }}
          >
            {busy && stopping ? '正在停止任务…' : stopping ? '停止并删除' : '确认删除会话'}
          </Button>
        </>
      }
    >
      <ErrorBox message={error || result.error} />
      {result.loading && <Loading />}
      {preview && (
        <>
          <p className="font-semibold [overflow-wrap:anywhere]">{preview.title}</p>
          <p>删除后，聊天记录和执行过程无法恢复。</p>
          <p>以下内容会保留：已发布知识、材料库、研发任务和长期记忆。</p>
          {(drafts > 0 || sources > 0) && <p role="status" className="rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] px-[11px] py-[9px] text-[12.5px] text-[#8a5a18]">
            同时清理{[drafts > 0 && `${drafts} 份未发布草稿`, sources > 0 && `${sources} 份独占临时材料`].filter(Boolean).join('和')}。
          </p>}
          {stopping && <p role="status" className="rounded-[10px] border border-[#eed7ab] bg-[#fef8ec] px-[11px] py-[9px] text-[12.5px] text-[#8a5a18]">
            该会话仍有正在执行的任务，确认后将先中止当前执行再删除。
          </p>}
          {blocked && (
            <div role="status" className="rounded-xl border border-[#f3c8c4] bg-[#fdf2f2] px-3 py-2 text-sm text-danger">
              <strong>当前不能删除</strong>
              <ul>
                {[...new Set(preview.blockers.map(blockerText))].map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {(error || result.error || blocked) && (
        <Button
          className="quiet button-quiet"
          disabled={busy}
          onClick={() => {
            setError('');
            setTick((n) => n + 1);
          }}
        >
          重新预览
        </Button>
      )}
    </Dialog>
  );
}
