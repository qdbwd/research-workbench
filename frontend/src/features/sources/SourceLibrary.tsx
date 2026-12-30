import { Database, Download, FileText } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { PageTitle, ErrorBox } from '../../shared/ui/components';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import type { Source } from '../../shared/types/types';
import { useDownloads } from './assets';
import { Retry, warning } from './AssetControls';
import { ComputeAssets } from './ComputeAssets';
import { UploadDialog } from './AssetDialogs';
import { DownloadDialog } from './DownloadForms';
import { DownloadQueue } from './DownloadQueue';

export function SourceLibrary({
  count,
  importButton,
  guide,
  sources,
  children,
}: {
  count?: number;
  importButton: ReactNode;
  guide: ReturnType<typeof useFeatureGuide>;
  sources: Source[] | null;
  children: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab');
  const assets = tab === 'assets',
    downloads = tab === 'downloads',
    reading = !assets && !downloads;
  const settings = downloads && params.get('view') === 'settings';
  const data = useDownloads(!settings);
  const { list, vault, reason, full, offline, quota, changed } = data;
  const actionsBlocked = !!reason;
  const blocked = !!data.uploadReason;
  const [modal, open] = useState<'upload' | 'download'>();
  const [notice, tell] = useState('');
  const help = useFeatureGuide('使用说明', {
    purpose: '「阅读材料」用于阅读与知识检索。「数据与模型」专供实验只读挂载，不进入向量检索。',
    steps: [
      '支持单资产最大 4 GB 的 8 MiB 分片上传，以及 HuggingFace、ModelScope 或白名单公开直链下载。',
      '点「查看抽样」按需查看前 5 行或文件清单。清理本地文件可保留资产记录与指纹。',
    ],
  });
  function go(next: string, id?: string) {
    const query = new URLSearchParams(params);
    query.set('tab', next);
    query.delete('view');
    query.delete('asset');
    if (id) query.set('asset', id);
    setParams(query);
    tell('');
    open(undefined);
  }
  const queued = () => {
    go('downloads');
    changed();
    tell('已加入后台受控下载队列');
  };
  const upload = () => open('upload');
  const download = () => open('download');
  const pending = list.data?.pending_approval_count,
    active = list.data?.active_count;
  if (settings) return <Navigate to="/system?tab=integrations#download-policy" replace />;
  const banner = (
    <>
      {reason && (!reading || !offline || full || blocked) && (
        <div id="library-limit" className="mb-3">
          {offline && !reading && (
            <div className={warning}>
              当前服务未开启外部下载，暂不可新建下载、批准、重试或重新拉取。
              {!blocked && '本地上传、查看和清理仍可用。'}
            </div>
          )}
          {full && (
            <>
              <ErrorBox message="磁盘配额已达 100%，已拦截新上传与下载。请清理闲置文件或前往「系统与维护 → 外部接入与策略」调高配额。" />
              <Link className="inline-flex items-center text-sm text-brand max-md:min-h-9" to="/system?tab=integrations#download-policy">调整配额 ↗</Link>
            </>
          )}
          {!offline && !full && (
            <span role="status" className="text-xs text-muted">
              {reason}
            </span>
          )}
          {blocked && (
            <span
              id="upload-limit"
              className={
                full || (!offline && data.checking) ? 'sr-only' : 'block text-xs text-muted'
              }
            >
              {data.uploadReason}
            </span>
          )}
        </div>
      )}
      {data.error && <Retry error={data.error} retry={data.reload} />}
    </>
  );
  return (
    <>
      <PageTitle
        title="材料与来源"
        titleActions={reading ? guide.trigger : assets ? help.trigger : null}
      >
        {!(reading && offline) && <Button className="max-md:min-h-9"
          variant={downloads ? 'primary' : 'secondary'}
          onClick={download}
          disabled={actionsBlocked}
          aria-describedby={actionsBlocked ? 'library-limit' : undefined}
        >
          受控下载
        </Button>}
        {reading
          ? importButton
          : assets && (
              <Button
                disabled={blocked}
                aria-describedby={blocked ? 'upload-limit' : undefined}
                onClick={upload}
              >
                上传数据/模型
              </Button>
            )}
      </PageTitle>
      {reading ? guide.panel : assets && help.panel}
      <div
        role="tablist"
        aria-label="材料与来源分区"
        className="mb-4 flex flex-wrap items-center gap-1 max-md:gap-1.5 border-b border-line max-md:border-0"
      >
        {(
          [
            ['reading', '阅读材料', FileText, reading, count],
            ['assets', '数据与模型', Database, assets, vault.data?.total],
            ['downloads', '下载管理', Download, downloads, undefined],
          ] as const
        ).map(([key, name, Icon, selected, n]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => go(key)}
            className={
              'max-md:mb-0 max-md:min-h-9 max-md:rounded-full max-md:border max-md:border-line max-md:bg-white max-md:aria-selected:border-[#cde0d8] max-md:aria-selected:bg-[#eef5f2] -mb-px inline-flex max-w-full flex-wrap items-center gap-1.5 border-b-2 bg-transparent px-[13px] py-[9px] text-[13.5px] ' +
              (selected
                ? 'border-brand font-semibold text-brand'
                : 'border-transparent font-medium text-control hover:text-ink')
            }
          >
            <Icon size={14} strokeWidth={1.75} />
            {name}
            {n != null && <StatusPill>{n}</StatusPill>}
            {key === 'downloads' && (
              <>
                {!!pending && <StatusPill tone="warning">{pending} 待审批</StatusPill>}
                {!!active && <StatusPill tone="success">{active} 活跃</StatusPill>}
              </>
            )}
          </button>
        ))}
      </div>
      {banner}
      {notice && (
        <p className="mb-2 text-xs text-brand" role="status">
          {notice}
        </p>
      )}
      {reading ? (
        children
      ) : assets ? (
        <ComputeAssets data={data} upload={upload} queued={queued} tell={tell} />
      ) : (
        <DownloadQueue
          data={data}
          sources={sources}
          download={download}
          tell={tell}
          jump={(id) => go('assets', id)}
        />
      )}
      {modal === 'upload' && quota && (
        <UploadDialog quota={quota} close={() => open(undefined)} changed={changed} tell={tell} />
      )}
      {modal === 'download' && (
        <DownloadDialog
          reading={reading}
          data={data}
          close={() => open(undefined)}
          queued={queued}
        />
      )}
    </>
  );
}
