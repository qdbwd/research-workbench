import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { send, ApiError } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import type { Source } from '../../shared/types/types';
import {
  active,
  bytes,
  categories,
  ongoing,
  providers,
  queue,
  statuses,
  useAction,
  type Downloads,
  type Job,
} from './assets';
import {
  actions,
  card,
  Chips,
  fields,
  ghost,
  info,
  main,
  meta,
  title,
  Track,
} from './AssetControls';
import { PolicyForm } from './DownloadForms';

export const target = (j: Job) =>
  j.target_domain === 'reading_source'
    ? '入阅读材料'
    : '入数据与模型 · ' + (j.asset_category ? categories[j.asset_category] : '其他数据包');
export function preflight(j: Job, d: Downloads) {
  const n = j.preflight_json.files?.length;
  return (
    (n != null ? n + ' 个文件' : '文件数量未知') +
    ' · ' +
    (j.estimated_bytes === null
      ? '体积未知 · 超剩余配额时将自动流式截断保护'
      : '预估 ' +
        bytes(j.estimated_bytes) +
        (d.quota
          ? ' · 下载后剩余配额约 ' + bytes(Math.max(0, d.quota.available_bytes - j.estimated_bytes))
          : ''))
  );
}

export function Progress({ job: j }: { job: Job }) {
  const pct = j.estimated_bytes
    ? Math.min(100, Math.round((100 * j.downloaded_bytes) / j.estimated_bytes))
    : undefined;
  return (
    <div className="mt-2">
      <Track percent={pct} />
      <div className="mt-1 text-xs text-muted tabular-nums">
        已下载 {bytes(j.downloaded_bytes)} / {bytes(j.estimated_bytes)}
        {pct != null && '（' + pct + '%）'} · {bytes(j.speed_bps)}/s
      </div>
    </div>
  );
}

const receipts = {
  approve: '已批准并派发至后台下载池',
  reject: '已驳回下载申请',
  cancel: '已取消下载',
  retry: '已重新入队下载',
  delete: '已删除下载记录，已入库资产不受影响',
};
export function JobActions({
  job: j,
  data,
  chat = false,
  tell,
  children,
}: {
  job: Job;
  data: Downloads;
  chat?: boolean;
  tell?: (s: string) => void;
  children: (buttons: ReactNode) => ReactNode;
}) {
  const [reject, open] = useState(false);
  const [reason, type] = useState('');
  const action = useAction();
  function decide(op: keyof typeof receipts) {
    const path = queue + '/' + encodeURIComponent(j.id);
    const body =
      op === 'cancel' || op === 'delete'
        ? undefined
        : {
            operation_id: crypto.randomUUID(),
            ...(op === 'reject' ? { reason: reason.trim() || null } : {}),
          };
    void action.run(
      (signal) =>
        send(
          op === 'delete' ? path : path + '/' + op,
          body,
          op === 'delete' ? 'DELETE' : 'POST',
          signal,
        ),
      () => {
        open(false);
        tell?.(receipts[op]);
        data.changed();
      },
      (e) => {
        if (e instanceof ApiError && [403, 404, 409].includes(e.status)) data.reload();
      },
    );
  }
  const online = {
    disabled: !!data.reason || action.busy,
    'aria-describedby': data.reason ? (chat ? 'chat-limit' : 'library-limit') : undefined,
  };
  const no = (
    <Button
      compact
      variant={chat ? 'secondary' : 'danger'}
      disabled={action.busy}
      onClick={() => {
        type('');
        action.setError('');
        open(true);
      }}
    >
      {chat ? '拒绝' : '驳回'}
    </Button>
  );
  const buttons = (
    <>
      {j.status === 'awaiting_approval' && (
        <>
          {chat && no}
          <Button
            compact
            variant={chat ? 'primary' : 'secondary'}
            {...online}
            onClick={() => decide('approve')}
          >
            批准下载
          </Button>
          {!chat && no}
        </>
      )}
      {['queued', 'downloading'].includes(j.status) && (
        <Button
          compact
          variant={chat ? 'secondary' : 'danger'}
          disabled={action.busy}
          onClick={() => decide('cancel')}
        >
          {chat ? '取消' : '取消下载'}
        </Button>
      )}
      {['failed', 'cancelled'].includes(j.status) && (
        <Button compact variant="secondary" {...online} onClick={() => decide('retry')}>
          重试
        </Button>
      )}
      {!ongoing(j) && (
        <button className={ghost} disabled={action.busy} onClick={() => decide('delete')}>
          删除
        </button>
      )}
    </>
  );
  return (
    <>
      {children(buttons)}
      {reject ? (
        <Dialog
          size="narrow"
          neutralBackdrop
          title="驳回下载申请"
          busy={action.busy}
          onClose={() => open(false)}
          footer={
            <>
              <Button variant="secondary" disabled={action.busy} onClick={() => open(false)}>
                取消
              </Button>
              <Button variant="danger" disabled={action.busy} onClick={() => decide('reject')}>
                确认驳回
              </Button>
            </>
          }
        >
          <ErrorBox message={action.error} />
          <div className={fields}>
            <label>
              驳回原因（可选，将反馈给智能体）
              <input
                value={reason}
                maxLength={2000}
                onChange={(e) => type(e.target.value)}
                placeholder="例如：体积偏大，请改用小样本子集"
              />
            </label>
          </div>
        </Dialog>
      ) : (
        action.error && (
          <div className="w-full">
            <ErrorBox message={action.error} />
          </div>
        )
      )}
    </>
  );
}

type Props = {
  data: Downloads;
  settings: boolean;
  download: () => void;
  tell: (s: string) => void;
  jump: (id: string) => void;
  sources: Source[] | null;
};
export function DownloadQueue({ data, settings, download, tell, jump, sources }: Props) {
  const [params, set] = useSearchParams();
  const [domain, scope] = useState('all'),
    [status, filter] = useState('all');
  const { jobs, list, reason } = data;
  const rows = jobs.filter(
    (j) =>
      (domain === 'all' || j.target_domain === domain) &&
      (status === 'all' ||
        (status === 'active'
          ? active(j)
          : status === 'terminal_other'
            ? !ongoing(j) && j.status !== 'completed'
            : j.status === status)),
  );
  return (
    <>
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <Chips
          label="下载管理视图"
          options={{
            queue: '下载队列与审批（' + jobs.length + '）',
            settings: '白名单、镜像与配额设置',
          }}
          value={settings ? 'settings' : 'queue'}
          choose={(v) => {
            const next = new URLSearchParams(params);
            if (v === 'settings') next.set('view', 'settings');
            else next.delete('view');
            set(next);
            tell('');
          }}
        />
        <span className="text-xs text-muted">
          删除历史记录不会影响已入库的阅读材料或数据与模型资产
        </span>
      </div>
      {settings ? (
        data.settings.data ? (
          <PolicyForm initial={data.settings.data} data={data} tell={tell} />
        ) : (
          !data.settings.error && <Loading />
        )
      ) : (
        <>
          <div className="mb-3.5 flex flex-wrap items-center gap-2">
            <Chips
              label="按目标分区筛选"
              value={domain}
              choose={scope}
              options={{ all: '全部分区', compute_asset: '数据与模型', reading_source: '阅读材料' }}
            />
            <span className="mx-0.5 h-4 w-px bg-line max-md:hidden" />
            <Chips
              label="按任务状态筛选"
              value={status}
              choose={filter}
              options={{
                all: '全部状态',
                awaiting_approval: '待审批',
                active: '进行中',
                completed: '已完成',
                terminal_other: '失败/取消/驳回',
              }}
            />
          </div>
          {jobs.length >= 100 && (
            <p className="text-xs text-muted">
              显示最近 100 条记录与补充待办，每种状态最多补取 100 条。
            </p>
          )}
          {!list.data ? (
            !list.error && <Loading />
          ) : !rows.length ? (
            <Empty title={jobs.length ? '当前筛选条件下暂无下载记录' : '暂无受控下载记录'}>
              可手动发起外部下载，或在研发对话中让智能体申请数据集、权重或论文 PDF。
              <br />
              <Button
                variant="secondary"
                compact
                disabled={!!reason}
                aria-describedby={reason ? 'library-limit' : undefined}
                onClick={download}
              >
                受控下载
              </Button>
            </Empty>
          ) : (
            <div className="grid grid-cols-1 gap-2.5">
              {rows.map((j) => {
                const asset = j.result_asset_id,
                  source = j.result_source_id;
                const tone =
                  j.status === 'awaiting_approval'
                    ? 'warning'
                    : ['failed', 'rejected'].includes(j.status)
                      ? 'danger'
                      : ['completed', 'downloading', 'verifying'].includes(j.status)
                        ? 'success'
                        : 'neutral';
                return (
                  <article key={j.id} className={card} aria-label={j.display_name}>
                    <div className={main}>
                      <div className={title}>
                        <h3>{j.display_name}</h3>
                        <StatusPill tone={tone}>{statuses[j.status]}</StatusPill>
                        {j.digest_changed && (
                          <StatusPill tone="warning">
                            上游指纹已变更 · 已按新内容恢复原资产
                          </StatusPill>
                        )}
                      </div>
                      <div className={meta}>
                        <span>归属：{target(j)}</span>
                        <span>发起：{j.requested_by === 'agent' ? '智能体申请' : '用户发起'}</span>
                        <span>来源：{providers[j.provider]}</span>
                        <span>体积：{bytes(j.estimated_bytes)}</span>
                        <span className="font-mono text-[11.5px]">{j.uri}</span>
                        {j.conversation_id && (
                          <span>
                            关联：
                            <Link
                              className="text-brand"
                              to={'/chat/' + encodeURIComponent(j.conversation_id)}
                            >
                              查看对应对话
                            </Link>
                          </span>
                        )}
                      </div>
                      {j.notes && <p className="m-0 mt-1 text-[12.5px] text-control">{j.notes}</p>}
                      {j.status === 'awaiting_approval' && (
                        <div className={info + ' mt-2'}>
                          预检结果：{preflight(j, data)}
                          {j.revision && ' · 版本 ' + j.revision}
                          {!!j.allow_patterns.length && ' · 子集 ' + j.allow_patterns.join(', ')}
                        </div>
                      )}
                      {active(j) && <Progress job={j} />}
                      {(j.error_message || j.error_code) && (
                        <div className="mt-1.5 text-xs text-danger">
                          原因：{j.error_message || j.error_code}
                        </div>
                      )}
                      {j.rejection_reason && (
                        <div className="mt-1.5 text-xs text-muted">
                          驳回意见：{j.rejection_reason}
                        </div>
                      )}
                    </div>
                    <JobActions job={j} data={data} tell={tell}>
                      {(buttons) => (
                        <div className={actions}>
                          {j.status === 'completed' &&
                            asset &&
                            data.vault.data &&
                            (data.vault.data.items.some((a) => a.id === asset) ? (
                              <Button variant="secondary" compact onClick={() => jump(asset)}>
                                查看资产
                              </Button>
                            ) : (
                              <span className="text-xs text-muted">资产已移除</span>
                            ))}
                          {j.status === 'completed' &&
                            source &&
                            sources &&
                            (sources.some((s) => s.id === source) ? (
                              <Link
                                className="button button-secondary button-compact"
                                to={'/sources/' + encodeURIComponent(source)}
                              >
                                查看材料
                              </Link>
                            ) : (
                              <span className="text-xs text-muted">材料已移除</span>
                            ))}
                          {buttons}
                        </div>
                      )}
                    </JobActions>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </>
  );
}
