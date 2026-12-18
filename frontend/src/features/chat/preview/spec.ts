import { validCompanionTarget, type CompanionSpace } from '../../../shared/companion/bridge';
import { classifyObject } from '../../../shared/ui/lineAnchor';

export type PreviewKind = 'companion' | 'excerpt' | 'web_snapshot' | 'source' | 'delivery' | 'workspace' | 'screenshot'
  | 'changeset' | 'knowledge' | 'research_delivery' | 'research_experiment' | 'experiment_artifact' | 'experiment_verifier' | 'experiment_script' | 'image';

export type PreviewTabSpec = {
  id: string;
  label: string;
  kind: PreviewKind;
  endpoint: string;
  fullUrl: string;
  companionSpace?: CompanionSpace;
  contextHint?: string;
  navigateRequest?: { sequence: number; to: string };
  downloadUrl?: string;
  line?: number;
  endLine?: number;
  icon?: string;
  filename?: string;
  width?: number; height?: number; bytes_size?: number;
  seriesId?: string;
  fromInspect?: boolean;
  script?: string;
  image?: boolean;
};

export type OpenPreview = (spec: PreviewTabSpec, trigger: HTMLElement) => void;

export const previewLabels: Record<PreviewKind, string> = {
  companion: '伴生工作台', excerpt: '摘录与回执', web_snapshot: '临时网页快照', source: '采集资料', delivery: '交付文件', workspace: '工作区文件',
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

export function companionPreview(href: string, label: string): PreviewTabSpec | undefined {
  if (/^\/api\/research-tasks\/[\w-]+\/experiments\/[\w-]+\/artifacts\/[\w.%-]+$/.test(href)
    && !/%(?:2f|5c|2e)|\/\.{1,2}$/i.test(href)) {
    return { id: href, label, kind: 'experiment_artifact', endpoint: href, fullUrl: href, image: /\.png$/i.test(href) };
  }
  return filePreview(href, label);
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

export function companionTab(space: CompanionSpace, path: string, label: string, contextHint?: string): PreviewTabSpec {
  const target = validCompanionTarget(path) ? path : '/' + space;
  return { id: 'companion:' + space, kind: 'companion', companionSpace: space,
    endpoint: target, fullUrl: target, label, contextHint };
}

export type WorkbenchSpaceShortcut = { space: CompanionSpace; label: string; description: string; path: string };
export type WorkbenchFeatured = {
  title: string; branch: string; description: string; main: PreviewTabSpec;
  actions: { label: string; spec: PreviewTabSpec }[];
};
export type WorkbenchCatalog = { featured?: WorkbenchFeatured; spaces?: WorkbenchSpaceShortcut[] };

export function companionHint(path: string, featured?: WorkbenchFeatured) {
  const { pathname, searchParams } = new URL(path, location.origin);
  const [, space, item, view] = pathname.split('/');
  if (space === 'knowledge') return item === 'reviews' ? '草稿审阅' : item ? '知识文章' : '知识目录';
  if (space === 'sources') return item ? '材料原文' : '材料列表';
  if (space === 'runs') return '运行记录';
  if (space !== 'research') return '文件阅读';
  if (!item) return '全部研发专题';
  const names: Record<string, string> = { map: '研究地图', brief: '简报与方法', experiments: '独立实验',
    commits: '分支与提交', deliveries: '研发成果', evidence: '摘录与回执', branches: '固定修订' };
  const tab = searchParams.get('tab') || view || (searchParams.has('delivery') ? 'deliveries' : 'brief');
  const current = featured && new URL(featured.main.fullUrl, location.origin);
  const branch = current?.pathname === pathname && current.searchParams.get('branch') === searchParams.get('branch')
    ? ' · 分支 ' + featured?.branch : '';
  return (Object.hasOwn(names, tab) ? names[tab] : '研发任务') + branch;
}
