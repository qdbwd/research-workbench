import { useEffect, useState, type ComponentProps } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send } from '../../../shared/api/api';
import type { Evidence, SourceDetail } from '../../../shared/types/types';
import { Button } from '../../../shared/ui/Button';
import { DocumentReader } from '../../../shared/ui/DocumentReader';
import { Empty, ErrorBox } from '../../../shared/ui/components';
import { FixedPassage } from './FixedPassage';
import { PreviewFailure, PreviewLoading, PreviewResource } from './PreviewResource';
import type { PreviewTabSpec } from './spec';

export function PreviewTitle({ children }: { children: string }) {
  return <h2 className="mt-0 mb-2 text-base font-semibold [overflow-wrap:anywhere]">{children}</h2>;
}

type ReaderActions = Pick<ComponentProps<typeof DocumentReader>, 'onOpenFile' | 'onOpenEvidence'>;

function SourceText({ version, markdown, ...actions }: { version: string; markdown: boolean } & ReaderActions) {
  return <PreviewResource<{ text: string; segments?: { text: string }[] }>
    asset="source" endpoint={`/api/source-versions/${encodeURIComponent(version)}/content`}>
    {(value) => <DocumentReader text={value.text ?? value.segments?.map((item) => item.text).join('\n\n') ?? ''}
      markdown={markdown} {...actions} />}
  </PreviewResource>;
}

function Screenshot({ spec }: { spec: PreviewTabSpec }) {
  const [revision, retry] = useState(0);
  const [image, setImage] = useState<string>();
  const [failure, setFailure] = useState<{ message: string; status?: number }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setFailure(undefined);
    setImage(undefined);
    void (async () => {
      try {
        const response = await fetch(spec.endpoint, { signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted) setFailure({ message: `读取截图失败（${response.status}）`, status: response.status });
          return;
        }
        const blob = await response.blob();
        if (!controller.signal.aborted) {
          objectUrl = URL.createObjectURL(blob);
          setImage(objectUrl);
        }
      } catch (reason) {
        if (!controller.signal.aborted) setFailure({ message: messageOf(reason) });
      }
    })();
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [spec.endpoint, revision]);
  async function save() {
    setSaving(true);
    setError('');
    try {
      const result = await send<{ viewer_url: string }>(`/api${spec.fullUrl}/promote`, { target: 'workspace' });
      setSaved(result.viewer_url);
    } catch (failure) { setError(messageOf(failure)); }
    finally { setSaving(false); }
  }
  if (failure) return <PreviewFailure {...failure} retry={() => retry(revision + 1)} />;
  if (!image) return <PreviewLoading />;
  return <>
    <PreviewTitle>网页截图</PreviewTitle>
    <figure className="m-0 overflow-hidden rounded-xl border border-line bg-canvas">
      <figcaption className="border-b border-line px-3 py-2 text-xs text-control">PNG 截图</figcaption>
      <img src={image} alt="网页取证截图" className="block h-auto w-full" />
    </figure>
    <div className="mt-3 flex flex-wrap gap-2">
      {saved ? <Link className="button button-secondary button-compact" to={saved}>查看已保存文件</Link>
        : <Button variant="secondary" compact disabled={saving} onClick={() => void save()}>保存到工作区</Button>}
    </div>
    <ErrorBox message={error} />
  </>;
}

export function GenericPreview({ spec, ...actions }: { spec: PreviewTabSpec } & ReaderActions) {
  switch (spec.kind) {
    case 'excerpt':
      return <PreviewResource<{title: string; text: string}> endpoint={spec.endpoint}>{value => <>
        <PreviewTitle>{value.title}</PreviewTitle>
        <DocumentReader {...actions} text={value.text} markdown />
      </>}</PreviewResource>;
    case 'evidence':
      return <PreviewResource<Evidence> endpoint={spec.endpoint}>{(value) => <>
        <PreviewTitle>{value.title}</PreviewTitle>
        <FixedPassage evidence={value} />
      </>}</PreviewResource>;
    case 'source':
      return <PreviewResource<SourceDetail> asset="source" endpoint={spec.endpoint}>{(value) => <>
          <PreviewTitle>{value.title}</PreviewTitle>
          {value.origin && <p className="mt-0 text-xs text-control [overflow-wrap:anywhere]">{value.origin}</p>}
          {value.version_id && value.status === 'ready' ? <SourceText {...actions} version={value.version_id} markdown={value.body_format === 'markdown'} />
            : <Empty title="材料正文暂不可用" />}
        </>}</PreviewResource>;
    case 'delivery':
    case 'workspace':
      return <PreviewResource<{ name: string; text: string | null; markdown?: boolean; reason?: string }> endpoint={spec.endpoint}>
        {(value) => <>
          <PreviewTitle>{value.name}</PreviewTitle>
          {value.text === null ? <p className="text-sm text-control">{value.reason}</p>
            : <DocumentReader {...actions} text={value.text} markdown={value.markdown} line={spec.line} />}
          {spec.downloadUrl && <a className="button button-secondary button-compact mt-3" href={spec.downloadUrl} download>下载文件</a>}
        </>}
      </PreviewResource>;
    case 'screenshot':
      return <Screenshot spec={spec} />;
    default:
      return null;
  }
}
