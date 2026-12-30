import { useLocation, useParams, useSearchParams } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import { GenericPreview } from '../chat/preview/GenericPreview';
import { filePreview } from '../chat/preview/spec';
import { parseLineAnchor } from '../../shared/ui/lineAnchor';
import { DocumentReader } from '../../shared/ui/DocumentReader';
import { Empty, Loading, PageTitle, ResourceUnavailable } from '../../shared/ui/components';
import { BackLink } from '../../shared/ui/Workbench';

export function WorkspaceFilePage() {
  const { deliveryId } = useParams();
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const path = params.get('path') ?? '';
  const trimmedPath = path.trim();
  const {line,endLine}=parseLineAnchor('?'+params+hash);
  const spec = !deliveryId ? filePreview('/files?'+params+hash, trimmedPath) : undefined;
  const endpoint = deliveryId
    ? `/api/deliveries/${deliveryId}/preview`
    : trimmedPath
      ? `/api/workspace/preview?path=${encodeURIComponent(trimmedPath)}`
      : null;
  const result = useResource<{
    name: string;
    text: string | null;
    markdown?: boolean;
    reason?: string;
  }>(spec?.kind==='image' ? null : endpoint);
  if (spec?.kind === 'image') return <>
    <BackLink to="/sources">返回材料与来源</BackLink>
    <PageTitle eyebrow="工作区文件" title={trimmedPath} />
    <GenericPreview spec={spec}/>
  </>;
  if (!endpoint) {
    return (
      <>
        <BackLink to="/sources">返回材料与来源</BackLink>
        <Empty title="未指定工作区文件">
          请从材料与交付页或运行产物详情中选择要查看的工作区文件。
        </Empty>
      </>
    );
  }
  if (result.loading) return <Loading />;
  if (!result.data) {
    return (
      <>
        <BackLink to="/sources">返回材料与来源</BackLink>
        <ResourceUnavailable status={result.errorStatus} message={result.error} />
      </>
    );
  }
  return (
    <>
      <BackLink to="/sources">返回材料与来源</BackLink>
      <PageTitle
        eyebrow={deliveryId ? '已交付文件' : '工作区文件'}
        title={result.data.name}
      >
        <a
          className="button secondary button-secondary max-md:min-h-9"
          href={
            deliveryId
              ? `/api/deliveries/${deliveryId}/download`
              : `/api/workspace/download?path=${encodeURIComponent(path)}`
          }
          download
        >
          下载文件
        </a>
      </PageTitle>
      <article className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5 source-reader min-w-0">
        {result.data.text === null ? (
          <p>{result.data.reason}</p>
        ) : (
          <DocumentReader
            key={deliveryId ?? path}
            text={result.data.text}
            markdown={result.data.markdown}
            line={line} endLine={endLine}
          />
        )}
      </article>
    </>
  );
}
