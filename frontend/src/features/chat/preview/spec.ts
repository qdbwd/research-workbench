import { classifyObject } from '../../../shared/ui/lineAnchor';

export type PreviewKind = 'excerpt' | 'web_snapshot' | 'source' | 'delivery' | 'workspace' | 'screenshot'
  | 'changeset' | 'knowledge' | 'research_delivery' | 'research_experiment' | 'experiment_artifact' | 'experiment_verifier' | 'experiment_script' | 'image';

export type PreviewTabSpec = {
  id: string;
  label: string;
  kind: PreviewKind;
  endpoint: string;
  fullUrl: string;
  downloadUrl?: string;
  line?: number;
  endLine?: number;
  filename?: string;
  width?: number; height?: number; bytes_size?: number;
  seriesId?: string;
  fromInspect?: boolean;
  script?: string;
  image?: boolean;
};

export type OpenPreview = (spec: PreviewTabSpec, trigger: HTMLElement) => void;

export const previewLabels: Record<PreviewKind, string> = {
  excerpt: '摘录与回执', web_snapshot: '临时网页快照', source: '采集资料', delivery: '交付文件', workspace: '工作区文件',
  image:'查看图片对照', experiment_script:'实验脚本', screenshot: '网页截图', changeset: '知识草稿', knowledge: '已发布知识',
  research_delivery: '研发成果', research_experiment: '独立实验', experiment_artifact: '实验产物', experiment_verifier: '评测裁判源码',
};

export function sourcePreview(id: string, title: string, url: string, version?: string | null): PreviewTabSpec {
  const parsed = new URL(url, window.location.origin);
  if (version) parsed.searchParams.set('version', version);
  const query = parsed.searchParams.size ? `?${parsed.searchParams}` : '';
  const path = `/sources/${encodeURIComponent(id)}${query}${parsed.hash}`;
  const endpoint = `/api/sources/${encodeURIComponent(id)}${version ? `?version_id=${encodeURIComponent(version)}` : ''}`;
  return { id: `source:${id}:${version ?? ''}`, label: title, kind: 'source', endpoint, fullUrl: path };
}

export function knowledgePreview(id: string, label: string, version?: string): PreviewTabSpec {
  const path = '/knowledge/' + encodeURIComponent(id);
  const key = version ? encodeURIComponent(version) : '';
  return { id: 'knowledge:' + id + ':' + key, label, kind: 'knowledge',
    endpoint: '/api' + path + (key ? '?version_id=' + key : ''),
    fullUrl: path + (key ? '?version=' + key : '') };
}

export function filePreview(href: string, label: string): PreviewTabSpec | undefined {
  const obj=classifyObject(href,label);
  if(!obj)return;
  if(obj.kind==='source'||obj.kind==='knowledge') {
    const version=new URL(href,window.location.origin).searchParams.get('version')||undefined;
    return obj.kind==='source'?sourcePreview(obj.key!,label,href,version):{...knowledgePreview(obj.key!,label,version),fullUrl:href};
  }
  if(obj.kind==='web_snapshot')return snapshotPreview(obj.key!,label);
  if(!('id' in obj) || !('endpoint' in obj))return;
  return {...obj,label,id:obj.id,endpoint:obj.endpoint};
}

export function snapshotPreview(id: string, label: string): PreviewTabSpec {
  const endpoint = '/api/web-snapshots/' + encodeURIComponent(id);
  return { id: 'web_snapshot:' + id, kind: 'web_snapshot', label, endpoint, fullUrl: endpoint };
}

export function screenshotPreview(runId: string, artifactId: string): PreviewTabSpec {
  const fullUrl = `/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`;
  return { id: `screenshot:${runId}:${artifactId}`, kind: 'screenshot', label: '网页截图',
    endpoint: `/api${fullUrl}/image`, fullUrl };
}
