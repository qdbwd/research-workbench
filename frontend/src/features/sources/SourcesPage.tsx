import { DeleteRecord, VersionNotice } from '../../shared/ui/VersionActions';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FileUp, FileText, ExternalLink, Search, Trash2 } from 'lucide-react';
import { api, messageOf, send, useResource } from '../../shared/api/api';
import { Badge, Empty, ErrorBox, Loading, PageTitle, ResourceUnavailable } from '../../shared/ui/components';
import { Dialog } from '../../shared/ui/Dialog';
import { BackLink } from '../../shared/ui/Workbench';
import type { Run, Source, SourceDetail } from '../../shared/types/types';
import { useWorkspace } from '../../shared/state/workspace';
import { DocumentReader } from '../../shared/ui/DocumentReader';
import { DeliveredFiles } from './DeliveredFiles';
import { AssetDeletionDialog } from './AssetDeletion';
import { SourceLibrary } from './SourceLibrary';

export function SourcesPage() {
  const [search] = useSearchParams();
  return <SourcesScope key={search.get('conversation_id') || 'library'} scoped={Boolean(search.get('conversation_id'))} />;
}

function SourcesScope({ scoped }: { scoped: boolean }) {
  const { version, refresh } = useWorkspace();
  const guide = useFeatureGuide('使用说明', {
    purpose: '统一存放上传的文件、粘贴文本和网页快照，供知识问答与研发工作台按固定版本引用。',
    steps: [
      '点右上角导入本地文件、粘贴文本或抓取公开网页，解析正文与原件会分开保存。',
      '可在「知识检索」页将常用材料编入向量知识库，方便按专题挂载。',
    ],
  });
  const [search] = useSearchParams();
  const { state } = useLocation();
  const conversationId = search.get('conversation_id');
  const scopeQuery = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : '';
  const result = useResource<Source[]>(`/api/sources${scopeQuery}${conversationId ? '&include_library=false' : ''}`, version);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<Source | null>(null);
  const [importKind, setImportKind] = useState<'file' | 'text' | 'url' | null>(state?.openImport ? 'text' : null);
  const [query, setQuery] = useState('');
  const visibleSources = result.data?.filter((source) =>
    `${source.title} ${source.origin ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const navigate = useNavigate();
  async function upload(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      const source = await api<SourceDetail | { source_id: string; job_id: string }>(
        `/api/sources/upload${scopeQuery}`,
        { method: 'POST', body: form },
      );
      refresh();
      navigate('job_id' in source ? `/runs/${source.job_id}` : `/sources/${source.id}${scopeQuery}`);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  const importButton = <Button type="button" onClick={() => { setError(''); setImportKind('file'); }}><FileUp size={16} /> 导入材料</Button>;
  const reading = <>
      <ErrorBox message={(!importKind ? error : '') || result.error} />
      {importKind && <Dialog title="导入材料" busy={busy} onClose={() => setImportKind(null)}>
      <label className="mb-4">来源
        <Select value={importKind} disabled={busy} onValueChange={(nextValue) => { setError(''); setImportKind(nextValue as 'file' | 'text' | 'url'); }}>
          <Select.Option value="file">本地文件</Select.Option><Select.Option value="text">粘贴文本</Select.Option><Select.Option value="url">公开网页</Select.Option>
        </Select>
      </label>
      <ErrorBox message={error} />
      {conversationId && <p className="text-sm text-control">材料将直接保存到材料库并关联到本会话，可跨会话复用；删除本会话不会删除该材料。</p>}
      {importKind === 'file' &&
        <label className="upload-zone relative mb-5.5 flex min-h-[285px] cursor-pointer flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed border-line bg-canvas px-4 py-6 text-center text-control transition-colors hover:border-brand hover:bg-[#eef5f2] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#b7d4c9] max-md:min-h-[200px]">
          <FileUp size={27} aria-hidden="true" />
          <strong className="text-sm font-semibold text-ink">{busy ? '正在导入…' : '上传学习材料'}</strong>
          <span className="text-xs text-muted">Markdown / TXT / PDF / Word / PPT / Excel · 最大 10 MiB</span>
          <span className="text-[11px] text-muted">PDF 后台解析，最多 40 页，支持普通中英文扫描页。</span>
          <span className="button button-secondary button-compact pointer-events-none mt-1 text-xs">
            {busy ? '正在导入…' : '选择本地文件'}
          </span>
          <input
            aria-label="上传材料文件"
            type="file"
            accept=".md,.txt,.pdf,.docx,.pptx,.xlsx"
            disabled={busy}
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              void upload(file);
            }}
          />
        </label>}
        {importKind === 'text' && <form
          className="text-import grid gap-2.5 [&>button]:justify-self-end"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              const source = await send<SourceDetail>('/api/sources/text', { title, content, ...(conversationId ? { conversation_id: conversationId } : {}) });
              refresh();
              setImportKind(null);
              navigate(`/sources/${source.id}${scopeQuery}`);
            } catch (error) {
              setError(messageOf(error));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className="mb-0 text-sm" htmlFor="material-title">
            材料标题
          </label>
          <input
            id="material-title"
            placeholder="给这份材料一个标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <label className="mb-0 text-sm" htmlFor="material-content">
            材料内容
          </label>
          <textarea
            id="material-content"
            rows={4}
            placeholder="粘贴正文，稍后在对话中关联…"
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          <Button disabled={busy || !title.trim() || !content.trim()}>保存材料</Button>
        </form>}
      {importKind === 'url' && <form
        className="text-import grid gap-2.5 [&>button]:justify-self-end"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const run = await send<Run>('/api/sources/url', {
              url,
              request_key: crypto.randomUUID(),
              ...(conversationId ? { conversation_id: conversationId } : {}),
            });
            refresh();
            setImportKind(null);
            navigate(`/runs/${run.id}`);
          } catch (error) {
            setError(messageOf(error));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="mb-0 text-sm" htmlFor="material-url">
          网页地址
        </label>
        <input
          id="material-url"
          type="url"
          placeholder="https://…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <p className="muted text-muted small text-xs">
          保存提取后的正文，可随时回看当时的版本。导入后台进行，不自动整理为知识文章。
        </p>
        <Button disabled={busy || !url.trim()}>开始导入网页</Button>
      </form>}
      </Dialog>}
      <div className="relative max-w-80">
        <input type="search" className="pr-9" aria-label="搜索材料" placeholder="搜索材料" value={query}
          onChange={(event) => setQuery(event.target.value)} />
        <Search size={17} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-control" />
      </div>
      <h2 className="section-title my-4.5 text-[17px] [&>span]:ml-[5px] [&>span]:text-xs [&>span]:text-muted">
        {conversationId ? '本会话使用的材料' : '已保存来源'} <span>{visibleSources?.length ?? 0}</span>
      </h2>
      {result.error ? null : result.loading ? (
        <Loading />
      ) : visibleSources?.length ? (
        <div className="grid gap-2.5">
          {visibleSources.map((source) => (
            <article className="source-list-row flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-white p-4 transition-colors hover:border-[#cde0d8]"
              key={source.id} aria-label={source.title}>
              <div className="min-w-0 flex-1 max-md:basis-full">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="m-0 text-sm font-semibold [overflow-wrap:anywhere]">{source.title}</h3>
                  <StatusPill>{source.kind === 'web' ? '网页' : source.kind === 'pdf' ? 'PDF 文档' :
                    source.kind === 'text' ? '文本' : source.kind === 'file' ? '上传文档' : '其他来源'}</StatusPill>
                </div>
                <p className="m-0 mt-1 text-xs text-muted [overflow-wrap:anywhere]">{source.origin || '本项目导入材料'}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Link className="button button-secondary button-compact" to={`/sources/${source.id}${scopeQuery}`}>
                  {source.kind === 'web' ? '查看已保存正文' : '查看原文'}
                </Link>
                {source.origin && /^https?:\/\//i.test(source.origin) &&
                  <a className="button button-secondary button-compact" href={source.origin} target="_blank" rel="noreferrer noopener">
                    打开原网页 ↗
                  </a>}
                <Button type="button" compact variant="subtleDanger" aria-label={`删除材料 ${source.title}`}
                  onClick={() => setRemoving(source)}><Trash2 size={14} aria-hidden="true" />删除</Button>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <Empty title={query.trim() ? '没有匹配的材料' : '还没有来源材料'}>{query.trim() ? '试试其他关键词。' : '导入文件或文本后，可在对话中选择它们。'}</Empty>
      )}
      {!conversationId && <p className="my-2 text-xs text-muted">阅读材料数量仅统计已保存来源；已交付文件独立计数，共用上述搜索。</p>}
      {!conversationId && <DeliveredFiles query={query} />}
      {removing && <AssetDeletionDialog kind="source" identity={removing.id} title={removing.title}
        conversationId={conversationId} onClose={() => setRemoving(null)} />}
    </>;
  if (!scoped) return <SourceLibrary count={result.data?.length} importButton={importButton} guide={guide}
    sources={result.data}>{reading}</SourceLibrary>;
  return <>
    {conversationId && <BackLink to={`/chat/${conversationId}`}>返回聊天</BackLink>}
    <PageTitle title="会话材料" titleActions={guide.trigger}>
      <Link className="button button-secondary" to="/sources">查看材料库</Link>
      {importButton}
    </PageTitle>
    {guide.panel}
    {reading}
  </>;
}

function SourceContent({ source, page }: { source: SourceDetail; page: string | null }) {
  const [parsed, setParsed] = useState(false);
  const content = useResource<{
    text: string;
    segments: { id: string; page: number | null; text: string; status: string; error?: string }[];
  }>(source.kind === 'pdf' && !parsed ? null : `/api/source-versions/${source.version_id}/content`);
  return (
    <>
      {source.kind === 'pdf' && (
        <div className="reader-toolbar mb-4.5 flex items-center gap-3">
          <Button
            className="secondary button-secondary small text-xs"
            onClick={() => setParsed(!parsed)}
          >
            {parsed ? '查看 PDF 原件' : '查看提取文本'}
          </Button>
        </div>
      )}
      {source.kind === 'pdf' && !parsed ? (
        <iframe
          className="pdf-reader block h-[75dvh] w-full rounded-lg border border-line"
          title={source.title}
          src={`/api/source-versions/${source.version_id}/original${page ? `#page=${encodeURIComponent(page)}` : ''}`}
        />
      ) : content.loading ? (
        <Loading />
      ) : content.error ? (
        <ErrorBox message={content.error} />
      ) : (
        content.data &&
        (source.kind === 'pdf' ? (
          content.data.segments.map((item) => (
            <section key={item.id}>
              <h3>第 {item.page} 页</h3>
              {item.status !== 'ready' && (
                <ErrorBox message={item.error || '本页提取失败，请查看原件'} />
              )}
              <DocumentReader text={item.text} />
            </section>
          ))
        ) : (
          <DocumentReader
            text={content.data.text}
            markdown={
              source.body_format
                ? source.body_format === 'markdown'
                : source.kind !== 'file' || /\.md$/i.test(source.title)
            }
          />
        ))
      )}
    </>
  );
}

export function SourcePage() {
  const { sourceId } = useParams();
  const { version: workspaceVersion, refresh } = useWorkspace();
  const navigate = useNavigate();
  const [action, setAction] = useState<'rename'|'delete'>();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function rename(){
    if(busy) return;
    if(!title.trim()){setError('请输入材料名称。');return;}
    setBusy(true);setError('');
    try {await send('/api/sources/'+sourceId,{title:title.trim()},'PATCH');setAction(undefined);refresh();}
    catch(failure){setError(messageOf(failure));} finally{setBusy(false);}
  }
  const [params, setParams] = useSearchParams();
  const version = params.get('version');
  const conversationId = params.get('conversation_id');
  const result = useResource<SourceDetail>(
    `/api/sources/${sourceId}${version ? `?version_id=${encodeURIComponent(version)}` : ''}`,
    workspaceVersion,
  );
  if (result.loading) return <Loading />;
  if (!result.data) {
    return (
      <>
        <BackLink to={conversationId ? `/sources?conversation_id=${encodeURIComponent(conversationId)}` : '/sources'}>
          {conversationId ? '返回会话材料' : '返回材料与来源'}
        </BackLink>
        <ResourceUnavailable status={result.errorStatus} message={result.error} />
      </>
    );
  }
  const source = result.data;
  return (
    <>
      <BackLink to={conversationId ? `/sources?conversation_id=${encodeURIComponent(conversationId)}` : '/sources'}>
        {conversationId ? '返回会话材料' : '返回材料与来源'}
      </BackLink>
      <PageTitle eyebrow={`版本 V${source.version}`} title={source.title}>
        <Badge status={source.status} />
        {!source.deleted && <><Button compact variant="secondary" onClick={()=>{setError('');setTitle(source.title);setAction('rename');}}>重命名</Button>
          <Button compact variant="subtleDanger" onClick={()=>setAction('delete')}>删除材料</Button></>}
        {!source.deleted && source.status === 'ready' &&
          <Link className="button button-secondary button-compact"
            to={`/retrieval?tab=docs&asset=source:${encodeURIComponent(source.id)}`}>查看分块与向量 ↗</Link>}
      </PageTitle>
      {action==='rename' && <Dialog title="重命名材料" onClose={()=>setAction(undefined)} busy={busy} footer={<>
        <Button variant="secondary" disabled={busy} onClick={()=>setAction(undefined)}>取消</Button><Button type="submit" form="source-rename" disabled={busy}>保存名称</Button></>}>
        <form id="source-rename" noValidate onSubmit={e=>{e.preventDefault();void rename();}}>
          <label>材料名称<input autoFocus required value={title} maxLength={500} disabled={busy} aria-invalid={Boolean(error && !title.trim())}
            onChange={e=>setTitle(e.target.value)} /></label><ErrorBox message={error}/>
        </form></Dialog>}
      {action==='delete' && <AssetDeletionDialog kind="source" identity={source.id} title={source.title} conversationId={conversationId}
        onClose={()=>setAction(undefined)} onDeleted={()=>navigate('/sources')}/>}
      <VersionNotice item={source} />
      {source.versions?.length ? <div className="mb-4 flex flex-wrap items-center gap-3">
        <label>材料版本
          <Select value={source.version_id} onValueChange={id => {
            const next = new URLSearchParams(params);
            next.set('version', id);
            next.delete('page');
            setParams(next);
          }}>
            {source.versions.map((entry, index) => <Select.Option key={entry.version_id} value={entry.version_id}>
              V{entry.version}{index === 0 ? ' · 当前版本' : ''}
            </Select.Option>)}
          </Select>
        </label>
        {source.versions[0].version_id !== source.version_id &&
          <DeleteRecord key={source.version_id} path={`/api/sources/${source.id}/versions/${source.version_id}`}
            onDeleted={() => {
              const next = new URLSearchParams(params);
              next.delete('version');
              next.delete('page');
              setParams(next, { replace: true });
            }} />}
      </div> : null}
      {source.deleted && (
        <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
          此材料已从材料库移除，后台正在完成清理。
        </p>
      )}
      <div className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5 source-reader min-w-0">
        <ErrorBox message={source.error} />
        <div className="row flex items-center gap-3 wrap flex-wrap reader-toolbar mb-4.5 flex items-center gap-3">
          {source.kind !== 'web' && source.original_available !== false && (
            <a
              href={`/api/source-versions/${source.version_id}/original`}
              target="_blank"
              rel="noreferrer"
              className="button secondary button-secondary"
            >
              <FileText size={16} />
              {source.mime_type?.startsWith('application/vnd.openxmlformats-officedocument.')
                ? '下载原件'
                : '查看原件'}
            </a>
          )}
          {source.origin && /^https?:\/\//i.test(source.origin) && (
            <a
              href={source.origin}
              target="_blank"
              rel="noreferrer noopener"
              className="button secondary button-secondary"
            >
              <ExternalLink size={16} />
              原始网页
            </a>
          )}
          <span className="muted text-muted small text-xs">完整保存版本 v{source.version}</span>
          {source.captured_at && (
            <span className="text-xs text-muted">
              保存于 {new Date(source.captured_at).toLocaleString('zh-CN')}
            </span>
          )}
        </div>
        {source.kind === 'web' && (
          <p className="mb-5 text-xs text-muted">
            这里是抓取时提取的正文，保留可识别的标题、代码和表格。网页交互、布局及部分动态内容可能未包含，可打开原始网页核对。
          </p>
        )}
        <SourceContent key={source.version_id} source={source} page={params.get('page')} />
      </div>
    </>
  );
}
