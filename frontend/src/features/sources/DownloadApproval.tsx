import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { StatusPill } from '../../shared/ui/StatusPill';
import { useDownloads } from './assets';
import { JobActions, preflight, Progress, target } from './DownloadQueue';
import { ghost, Retry } from './AssetControls';

/** 与运行审批分离。只占输入托盘上方的上下文槽，不改变草稿与发送权限。 */
export function DownloadApproval({
  conversationId,
  revision,
}: {
  conversationId: string;
  revision: string;
}) {
  const data = useDownloads(true, revision, conversationId);
  const [selected, select] = useState('');
  const { jobs, reason } = data;
  const panel=useRef<HTMLElement>(null);
  useEffect(()=>{
    const focus=(e:Event)=>{const id=(e as CustomEvent).detail;if(typeof id==='string'&&jobs.some(j=>j.id===id)) select(id);panel.current?.scrollIntoView?.({block:'nearest'});panel.current?.focus({preventScroll:true})};
    window.addEventListener('workbench:focus-download',focus);return()=>window.removeEventListener('workbench:focus-download',focus);
  },[jobs]);
  const index = Math.max(
    0,
    jobs.findIndex((j) => j.id === selected),
  );
  const job = jobs[index];
  if (!job)
    return data.list.error ? (
      <Retry error="未能检查当前对话的下载申请" retry={data.reload} />
    ) : null;
  const pending = job.status === 'awaiting_approval';
  return (
    <section
      ref={panel} tabIndex={-1} role="region"
      aria-label={pending ? '待批准操作' : '后台下载进行中'}
      className={
        'mb-2.5 max-h-[40dvh] min-w-0 space-y-2.5 overflow-auto rounded-2xl border bg-white px-[15px] py-[13px] shadow-[0_6px_22px_rgba(15,23,42,0.06)] ' +
        (pending ? 'border-[#eed7ab]' : 'border-line')
      }
    >
      <JobActions key={job.id} job={job} chat data={data}>
        {(buttons) => (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h2 className="m-0 min-w-0 text-[13px] font-semibold [overflow-wrap:anywhere]">
                {pending ? '申请外部下载：' : ''}
                {job.display_name}
              </h2>
              <div className="flex flex-wrap items-center gap-1.5">
                {jobs.length > 1 && (
                  <>
                    <span className="text-xs text-muted tabular-nums">
                      {index + 1} / {jobs.length} 条
                    </span>
                    <button
                      type="button"
                      className={ghost}
                      aria-label="上一条下载"
                      onClick={() => select(jobs[Math.max(0, index - 1)].id)}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      className={ghost}
                      aria-label="下一条下载"
                      onClick={() => select(jobs[Math.min(jobs.length - 1, index + 1)].id)}
                    >
                      ›
                    </button>
                  </>
                )}
                {pending ? (
                  <span className="shrink-0 rounded-full border border-[#eed7ab] bg-[#fef8ec] px-2 py-0.5 text-[11px] font-medium text-[#8a5a18]">
                    等待批准
                  </span>
                ) : (
                  <>
                    <StatusPill tone="success">
                      {job.status === 'queued'
                        ? '排队中'
                        : job.status === 'verifying'
                          ? '校验中'
                          : '后台下载中'}
                    </StatusPill>
                    {buttons}
                  </>
                )}
              </div>
            </div>
            {data.error && <Retry error={data.error} retry={data.reload} />}
            {pending ? (
              <>
                <p className="m-0 text-[12.5px] text-control [overflow-wrap:anywhere]">
                  {target(job)} · {preflight(job, data)}
                </p>
                <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-canvas px-2.5 py-2 text-xs [overflow-wrap:anywhere]">
                  {job.uri}
                  {job.revision && '\n版本：' + job.revision}
                  {!!job.allow_patterns.length && '\n子集：' + job.allow_patterns.join(', ')}
                </pre>
                {reason && (
                  <p
                    id="chat-limit"
                    role={data.checking ? 'status' : 'alert'}
                    className={'m-0 text-xs ' + (data.checking ? 'text-muted' : 'text-danger')}
                  >
                    {reason}
                    {!data.checking && '，暂不可批准在线下载。'}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link to="/sources?tab=downloads" className={ghost}>
                    前往下载管理
                  </Link>
                  <div className="flex flex-wrap justify-end gap-2">{buttons}</div>
                </div>
              </>
            ) : (
              <Progress job={job} />
            )}
          </>
        )}
      </JobActions>
    </section>
  );
}
