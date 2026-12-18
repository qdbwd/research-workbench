import { Lightbox } from '../images/ImageViews';
import { safeImageEndpoint } from '../images/attachments';
import { request } from '../../../shared/auth/auth';
import { VersionNotice } from '../../../shared/ui/VersionActions';
import { useEffect, useState, type ComponentProps } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send } from '../../../shared/api/api';
import type { SourceDetail } from '../../../shared/types/types';
import { Button } from '../../../shared/ui/Button';
import { DocumentReader } from '../../../shared/ui/DocumentReader';
import { Empty, ErrorBox } from '../../../shared/ui/components';
import { PreviewFailure, PreviewLoading, PreviewResource } from './PreviewResource';
import type { PreviewTabSpec } from './spec';

export function PreviewTitle({ children }: { children: string }) {
  return <h2 className="mt-0 mb-2 text-base font-semibold [overflow-wrap:anywhere]">{children}</h2>;
}

type ReaderActions = Pick<ComponentProps<typeof DocumentReader>, 'onOpenFile'>;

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
  const [trigger,setTrigger]=useState<HTMLElement|null>(null);
  const [meta,setMeta]=useState({width:0,height:0,size:0});
  const capture=spec.kind==='screenshot';
  const filename=spec.filename??(capture?'网页截图.png':spec.label);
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
        if(!safeImageEndpoint(spec.endpoint))throw new Error('图片地址不可用。');
        const response = await request(spec.endpoint, { signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted) setFailure({ message: `读取图片失败（${response.status}）`, status: response.status });
          return;
        }
        const blob = await response.blob();
        if (!controller.signal.aborted) {
          // 下载端点可返回 octet-stream；只给当前图像元素使用，绝不当作 HTML 嵌入。
          objectUrl = URL.createObjectURL(blob);
          setMeta({width:0,height:0,size:blob.size});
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
    <PreviewTitle>{capture?'网页截图':filename}</PreviewTitle>
    <figure className="m-0 overflow-hidden rounded-xl border border-line bg-canvas">
      <figcaption className="border-b border-line px-3 py-2 text-xs text-control">{spec.fromInspect ? '助手「查看图片」对照原图' : capture ? 'PNG 截图' : '图片预览'}</figcaption>
      <img src={image} alt={capture?"网页取证截图":filename} className="block h-auto w-full object-contain" onError={()=>setFailure({message:'图片暂不可用，无法解码原图。'})} onLoad={e=>{const {naturalWidth:width,naturalHeight:height}=e.currentTarget;setMeta(prev=>({...prev,width,height}));}}/>
    </figure>
    <div className="mt-3 flex flex-wrap gap-2">
      <Button variant="secondary" compact onClick={e=>setTrigger(e.currentTarget)}>大图预览</Button>
      <a className="button button-secondary button-compact" href={image} download={filename}>下载原图</a>
      {capture&&(saved ? <Link className="button button-secondary button-compact" to={saved}>查看已保存文件</Link>
        : <Button variant="secondary" compact disabled={saving} onClick={() => void save()}>保存到工作区</Button>)}
    </div>
    {trigger&&<Lightbox trigger={trigger} initial={0} close={()=>setTrigger(null)} images={[{id:spec.id,kind:'image',filename,mime_type:'image/png',bytes_size:spec.bytes_size||meta.size,width:spec.width||meta.width,height:spec.height||meta.height,url:spec.endpoint,objectUrl:image}]}/>}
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
    case 'source':
      return <PreviewResource<SourceDetail> asset="source" endpoint={spec.endpoint}>{(value) => <>
          <VersionNotice item={value} />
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
            : <DocumentReader {...actions} text={value.text} markdown={value.markdown} line={spec.line} endLine={spec.endLine} />}
          {spec.downloadUrl && <a className="button button-secondary button-compact mt-3" href={spec.downloadUrl} download>下载文件</a>}
        </>}
      </PreviewResource>;
    case 'image':
    case 'screenshot':
      return <Screenshot key={spec.endpoint} spec={spec} />;
    default:
      return null;
  }
}
