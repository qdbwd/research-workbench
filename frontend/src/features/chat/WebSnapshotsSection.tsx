import { useEffect, useRef, useState } from 'react';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { snapshotPreview, type OpenPreview } from './preview/spec';

const tiers = { primary: '一级来源', secondary: '二级分析', community: '三级社区' };
const kinds = { html: '网页', pdf: '在线 PDF', browser: '无头渲染' };
export type SnapshotBranch = { taskId: string; branchId: string; branchName: string };
export type SnapshotMeta = {
  id: string;
  conversation_id: string;
  root_run_id: string | null;
  run_id: string | null;
  url: string;
  canonical_url: string;
  title: string;
  domain: string;
  authority_tier: keyof typeof tiers;
  content_kind: keyof typeof kinds;
  excerpt: string;
  char_count: number;
  status: 'active' | 'promoted' | 'expired';
  recommended: boolean;
  can_retain: boolean;
  promoted_source_id: string | null;
  promoted_version_id: string | null;
  promoted_source_url: string | null;
  expires_at: string;
  created_at: string;
  expired_at: string | null;
};
type Entry = {
  snapshot_id: string;
  source_id: string;
  version_id: string;
  title: string;
  url: string;
  collection_ids: string[];
  rag_index_enqueued: boolean;
};
type Receipt = {
  retained: Entry[];
  already_retained: Entry[];
  failed: { snapshot_id: string; reason: string; detail: string }[];
  anchored_to_research: boolean;
};
export function Original({ url, label = '原网页 ↗' }: { url: string; label?: string }) {
  return /^https?:\/\//i.test(url) ? (
    <a
      className="button button-secondary button-compact text-xs"
      target="_blank"
      rel="noopener noreferrer"
      href={url}
    >
      {label}
    </a>
  ) : null;
}
function Meta({ item: s }: { item: SnapshotMeta }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted">
      <StatusPill
        tone={
          s.authority_tier === 'primary'
            ? 'success'
            : s.authority_tier === 'community'
              ? 'warning'
              : 'neutral'
        }
      >
        {tiers[s.authority_tier]}
      </StatusPill>
      {kinds[s.content_kind]} · {s.domain}
      <StatusPill
        tone={s.status === 'promoted' ? 'success' : s.status === 'expired' ? 'warning' : 'neutral'}
      >
        {s.status === 'promoted' ? '已入材料库' : s.status === 'expired' ? '已过期' : '临时快照'}
      </StatusPill>
    </span>
  );
}

export function WebSnapshotsSection({
  runId,
  branch,
  open,
}: {
  runId: string;
  branch?: SnapshotBranch;
  open?: OpenPreview;
}) {
  const { version } = useWorkspace();
  const { data, error, loading } = useResource<{
    items: SnapshotMeta[];
    total: number;
    run_id: string;
  }>('/api/runs/' + encodeURIComponent(runId) + '/web-snapshots', version);
  const [show, setShow] = useState(false);
  if (!data) return <ErrorBox message={error || (loading ? '' : '未找到参考网页')} />;
  const available = data.items.some((s) => s.can_retain || s.status === 'promoted');
  return (
    <section className="grid min-w-0 gap-2 text-xs [overflow-wrap:anywhere]" aria-label="参考网页">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          参考网页（默认临时快照，24 小时后自动清理，不污染材料库 · 可向下滚动查看全部）
        </strong>
        <Button compact variant="secondary" disabled={!available} onClick={() => setShow(true)}>
          精选保留到材料库…
        </Button>
      </div>
      {!available && (
        <span className="text-muted">
          没有可保留的临时网页
        </span>
      )}
      <ErrorBox message={error} />
      <div className="scrollbar-subtle grid max-h-[270px] gap-2 overflow-y-auto overscroll-contain pr-1">
        {data.items.map((s) => (
          <div
            key={s.id}
            className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-[10px] border border-line bg-white px-2.5 py-[9px] hover:border-[#cbd5e1]"
          >
            <div className="grid min-w-0 flex-[1_1_200px] gap-[3px]">
              {open ? (
                <button
                  className="text-left text-[13px] font-semibold hover:text-brand hover:underline"
                  onClick={(e) => open(snapshotPreview(s.id, s.title), e.currentTarget)}
                >
                  {s.title}
                </button>
              ) : (
                <strong>{s.title}</strong>
              )}
              <Meta item={s} />
              <span className="line-clamp-2 leading-normal text-control">{s.excerpt}</span>
            </div>
            {open ? (
              <Button
                compact
                variant="secondary"
                onClick={(e) => open(snapshotPreview(s.id, s.title), e.currentTarget)}
              >
                {s.status === 'expired' ? '查看外链' : '预览'}
              </Button>
            ) : (
              <Original url={s.url} />
            )}
          </div>
        ))}
      </div>
      {show && (
        <WebSnapshotRetainModal
          key={branch?.branchId}
          items={data.items}
          branch={branch}
          close={() => setShow(false)}
        />
      )}
    </section>
  );
}

export function useRetain() {
  const { refresh } = useWorkspace();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  useEffect(() => () => pending.current?.abort(), []);
  async function retain(ids: string[], groups: string[], branch?: SnapshotBranch) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    setConflict(false);
    try {
      const result = await send<Receipt>(
        '/api/web-snapshots/retain',
        {
          snapshot_ids: ids,
          collection_ids: groups,
          ...(branch ? { research_task_id: branch.taskId, branch_id: branch.branchId } : {}),
        },
        'POST',
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setReceipt(result);
        refresh();
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (branch && e instanceof ApiError && e.status === 409) setConflict(true);
      else
        setError(
          e instanceof ApiError && e.status === 400 ? '此会话不允许保留网页。' :
          e instanceof ApiError && e.status === 404 ? '所选网页或向量知识库已不存在，请关闭后重新选择。' : messageOf(e),
        );
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { busy, error, conflict, receipt, retain };
}
function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}
const check =
  'm-0 flex min-w-0 flex-row items-start gap-2 text-[12.5px] font-normal [&_input]:mt-1 [&_input]:shrink-0 [&_input]:accent-brand';
const box = 'rounded-xl border border-line bg-white p-2.5';
function WebSnapshotRetainModal({
  items,
  branch,
  close,
}: {
  items: SnapshotMeta[];
  branch?: SnapshotBranch;
  close: () => void;
}) {
  const groups = useResource<{ id: string; name: string }[]>('/api/retrieval/collections');
  const [ids, pick] = useState(() =>
    items
      .filter((s) => s.status !== 'expired' && s.can_retain && s.authority_tier === 'primary')
      .slice(0, 50)
      .map((s) => s.id),
  );
  const [libs, assign] = useState<string[]>([]);
  const [join, setJoin] = useState(!!branch);
  const { busy, error, conflict, receipt, retain } = useRetain();
  const conflictBanner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (conflict) conflictBanner.current?.scrollIntoView?.({ block: 'nearest' });
  }, [conflict]);
  return (
    <Dialog
      title="精选保留到材料库"
      size="large"
      onClose={close}
      busy={busy}
      footerStart={
        receipt
          ? '产出卡与分栏预览状态已同步更新'
          : '已选 ' +
            ids.length +
            ' 份来源 · ' +
            (libs.length ? '顺便归入 ' + libs.length + ' 个向量知识库' : '仅收入材料库')
      }
      footer={
        receipt ? (
          <Button compact onClick={close}>
            完成
          </Button>
        ) : (
          <>
            <Button compact variant="secondary" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              compact
              disabled={busy || !ids.length}
              onClick={() => retain(ids, libs, join ? branch : undefined)}
            >
              确认保留
            </Button>
          </>
        )
      }
    >
      <div className="grid min-w-0 gap-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
        <ErrorBox message={error} />
        {receipt ? (
          <div className="scrollbar-subtle grid max-h-[290px] gap-2 overflow-y-auto pr-1">
            <div role="status" className="rounded-lg bg-[#eef5f2] p-3 text-brand">
              保留操作已完成
              {receipt.anchored_to_research
                ? '，并已加入当前研发分支（' + branch?.branchName + '）的参考资料清单'
                : ''}
              。
            </div>
            {(['retained', 'already_retained'] as const).map((k) => (
              <div key={k} className={box}>
                <strong>
                  {k === 'retained' ? '新保留到材料库' : '已在材料库中，已自动复用'}（
                  {receipt[k].length}）
                </strong>
                {receipt[k].map((x) => (
                  <div className="mt-1" key={x.snapshot_id}>
                    • {x.title} {x.rag_index_enqueued && '已自动入队 1 次向量索引'}{' '}
                    {x.collection_ids.length > 0 &&
                      '已归入 ' + x.collection_ids.length + ' 个向量知识库'}
                  </div>
                ))}
              </div>
            ))}
            <div className={box}>
              <strong>未能保留（{receipt.failed.length}）</strong>
              {receipt.failed.map((x) => {
                const item = items.find((s) => s.id === x.snapshot_id);
                return (
                  <div key={x.snapshot_id}>
                    {item?.title} · {x.detail} {item && <Original url={item.url} />}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <>
            <div className="rounded-lg bg-[#eef5f2] p-3 text-brand">
              已默认预勾选一级来源（官方 / 论文 / 源码）。未勾选的临时网页快照将继续在默认 24
              小时后自动清理。
            </div>
            {conflict && join && (
              <div
                role="alert"
                ref={conflictBanner}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#fef8ec] p-3 text-[#8a5a18]"
              >
                研发分支暂不可写，可能有待验收成果或任务正在运行。
                <Button
                  compact
                  variant="secondary"
                  disabled={!ids.length || busy}
                  onClick={() => {
                    setJoin(false);
                    void retain(ids, libs);
                  }}
                >
                  取消加入研发分支并继续保留
                </Button>
              </div>
            )}
            <fieldset disabled={busy} className="m-0 grid min-w-0 gap-2 border-0 p-0">
              <div className="overflow-hidden rounded-xl border border-line">
                <div className="flex justify-between bg-canvas px-3 py-2 font-semibold">
                  待选参考网页（共 {items.length} 份 · 可独立滚动）<span>已选 {ids.length} 份</span>
                </div>
                <div className="scrollbar-subtle grid max-h-[248px] max-md:max-h-[22dvh] gap-1.5 overflow-y-auto overscroll-contain p-2">
                  {items.map((s) => (
                    <label
                      key={s.id}
                      className={
                        check +
                        ' rounded-lg border border-line p-2 has-checked:border-[#cde0d8] has-checked:bg-[#eef5f2]'
                      }
                    >
                      <input
                        type="checkbox"
                        aria-describedby={s.status === 'expired' ? 'expired-'+s.id : undefined}
                        checked={ids.includes(s.id)}
                        disabled={
                          s.status === 'expired' || (s.status === 'active' && !s.can_retain) ||
                          (!ids.includes(s.id) && ids.length >= 50)
                        }
                        onChange={() => pick(toggle(ids, s.id))}
                      />
                      <span className="grid min-w-0 gap-1">
                        <strong>{s.title}</strong>
                        <Meta item={s} />
                        {s.status === 'expired' && <span className="text-xs text-muted" id={'expired-'+s.id}>已过期，无法保留到材料库</span>}
                        {s.status !== 'expired' && s.can_retain && s.authority_tier === 'primary' && (
                          <span className="text-xs text-brand">推荐预选</span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              {ids.length >= 50 && '一次最多保留 50 份来源'}
              <strong>保存落点</strong>
              <label className={check}>
                <input type="checkbox" checked disabled />
                永久收入正式材料库（相同网址自动去重，入库自动完成 1 次向量索引）
              </label>
              <div className="text-muted">
                快捷归入向量知识库（可选，默认不选，归入多个向量知识库 100%
                复用同一份分块，不重复计算）
              </div>
              <ErrorBox message={groups.error} />
              <div className="scrollbar-subtle grid max-h-[112px] max-md:max-h-[10dvh] gap-1.5 overflow-y-auto overscroll-contain pr-1 md:grid-cols-2">
                {groups.data?.map((g) => (
                  <label key={g.id} className={check + ' rounded-lg border border-line p-2'}>
                    <input
                      type="checkbox"
                      checked={libs.includes(g.id)}
                      disabled={!libs.includes(g.id) && libs.length >= 10}
                      onChange={() => assign(toggle(libs, g.id))}
                    />
                    {g.name}
                  </label>
                ))}
                {groups.data?.length === 0 && '暂无向量知识库'}
              </div>
              {libs.length >= 10 && '一次最多选择 10 个向量知识库'}
              {branch && (
                <label className={check}>
                  <input
                    type="checkbox"
                    checked={join}
                    onChange={(e) => setJoin(e.target.checked)}
                  />
                  同时加入当前研发分支（{branch.branchName}
                  ）的参考资料清单（仅记录引用指针，不复制副本）
                </label>
              )}
            </fieldset>
          </>
        )}
      </div>
    </Dialog>
  );
}
