import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ArrowLeft, FileUp, Plus, Search } from 'lucide-react';
import { api, messageOf, send } from '../../shared/api/api';
import type { Run, Source, SourceDetail } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { useWorkspace } from '../../shared/state/workspace';

const kindLabels: Record<string, string> = {
  file: '文件',
  text: '文本',
  web: '网页',
  pdf: 'PDF',
};

export function MaterialPickerDialog({
  conversationId,
  materials,
  initialSelected,
  composerReady,
  busy: outerBusy,
  onApply,
  onClose,
}: {
  conversationId?: string;
  materials: Source[];
  initialSelected: string[];
  composerReady: boolean;
  busy: boolean;
  onApply: (selected: string[]) => void;
  onClose: () => void;
}) {
  const { refresh } = useWorkspace();
  const location = useLocation();
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [query, setQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const [importKind, setImportKind] = useState<'file' | 'text' | 'url'>('file');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [notice, setNotice] = useState<{ text: string; runId?: string } | null>(null);
  const [importedSources, setImportedSources] = useState<Source[]>([]);

  const scopeQuery = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : '';
  const merged = [...importedSources, ...materials].filter(
    (item, idx, arr) => arr.findIndex((other) => other.id === item.id) === idx,
  );
  const visibleMaterials = merged.filter((source) =>
    source.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );

  function rememberSource(detail: SourceDetail) {
    const summary: Source = {
      id: detail.id,
      title: detail.title,
      kind: detail.kind,
      origin: detail.origin ?? null,
    };
    setImportedSources((prev) => [summary, ...prev.filter((item) => item.id !== summary.id)]);
    setSelected((prev) => (prev.includes(detail.id) ? prev : [...prev, detail.id]));
    refresh();
  }

  async function uploadFile(file: File | undefined) {
    if (!file) return;
    setImportBusy(true);
    setImportError('');
    setNotice(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const result = await api<SourceDetail | { source_id: string; job_id: string }>(
        `/api/sources/upload${scopeQuery}`,
        { method: 'POST', body: form },
      );
      if ('job_id' in result) {
        refresh();
        setNotice({
          text: `已提交「${file.name}」到后台解析，当前对话不会中断。解析就绪后即可在列表中勾选。`,
          runId: result.job_id,
        });
        setImporting(false);
      } else {
        rememberSource(result);
        setNotice({ text: `已导入并勾选「${result.title}」。` });
        setImporting(false);
      }
    } catch (failure) {
      setImportError(messageOf(failure));
    } finally {
      setImportBusy(false);
    }
  }

  async function submitText() {
    if (!title.trim() || !content.trim()) return;
    setImportBusy(true);
    setImportError('');
    setNotice(null);
    try {
      const result = await send<SourceDetail>('/api/sources/text', {
        title: title.trim(),
        content,
        ...(conversationId ? { conversation_id: conversationId } : {}),
      });
      rememberSource(result);
      setTitle('');
      setContent('');
      setNotice({ text: `已保存并勾选「${result.title}」。` });
      setImporting(false);
    } catch (failure) {
      setImportError(messageOf(failure));
    } finally {
      setImportBusy(false);
    }
  }

  async function submitUrl() {
    if (!url.trim()) return;
    setImportBusy(true);
    setImportError('');
    setNotice(null);
    try {
      const run = await send<Run>('/api/sources/url', {
        url: url.trim(),
        request_key: crypto.randomUUID(),
        ...(conversationId ? { conversation_id: conversationId } : {}),
      });
      refresh();
      setUrl('');
      setNotice({
        text: '已提交后台网页抓取，当前对话保持不变。抓取完成后会自动出现在材料列表中。',
        runId: run.id,
      });
      setImporting(false);
    } catch (failure) {
      setImportError(messageOf(failure));
    } finally {
      setImportBusy(false);
    }
  }

  return (
    <Dialog
      title={importing ? '导入材料' : '关联材料'}
      busy={importBusy}
      onClose={onClose}
      footer={
        importing ? (
          <>
            <Button
              type="button"
              className="button-quiet rounded-full"
              disabled={importBusy}
              onClick={() => {
                setImportError('');
                setImporting(false);
              }}
            >
              <ArrowLeft size={14} aria-hidden="true" /> 返回列表
            </Button>
            {importKind === 'text' && (
              <Button
                type="button"
                className="rounded-full"
                disabled={importBusy || !title.trim() || !content.trim()}
                onClick={() => void submitText()}
              >
                {importBusy ? '正在保存…' : '保存到材料库'}
              </Button>
            )}
            {importKind === 'url' && (
              <Button
                type="button"
                className="rounded-full"
                disabled={importBusy || !url.trim()}
                onClick={() => void submitUrl()}
              >
                {importBusy ? '正在提交…' : '开始抓取网页'}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button type="button" className="button-quiet rounded-full" onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              className="rounded-full"
              onClick={() => {
                onApply(selected);
                onClose();
              }}
            >
              确定（{selected.length}）
            </Button>
          </>
        )
      }
    >
      {importing ? (
        <div className="grid gap-3.5">
          <div className="grid grid-cols-3 gap-1 rounded-full border border-line bg-[#f3f4f6] p-1">
            {(
              [
                ['file', '本地文件'],
                ['text', '粘贴文本'],
                ['url', '公开网页'],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                disabled={importBusy}
                aria-pressed={importKind === kind}
                onClick={() => {
                  setImportError('');
                  setImportKind(kind);
                }}
                className={`cursor-pointer rounded-full border-0 px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  importKind === kind
                    ? 'bg-white text-brand shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                    : 'bg-transparent text-control hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <ErrorBox message={importError} />

          {importKind === 'file' && (
            <label className="m-0 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[#cfd8d3] bg-canvas px-4 py-7 text-center text-xs text-control transition-colors hover:border-brand hover:bg-[#eef5f2]">
              <FileUp size={22} className="text-brand" aria-hidden="true" />
              <strong className="text-sm font-semibold text-ink">
                {importBusy ? '正在上传并导入…' : '点击选择本地文件'}
              </strong>
              <span className="text-muted">Markdown / TXT / PDF / Word / PPT / Excel · 最大 10 MiB</span>
              <span className="text-[11px] text-muted">
                导入后留在当前对话并自动勾选，不跳离页面
              </span>
              <input
                aria-label="选择本地材料文件"
                type="file"
                accept=".md,.txt,.pdf,.docx,.pptx,.xlsx"
                disabled={importBusy}
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  void uploadFile(file);
                }}
              />
            </label>
          )}

          {importKind === 'text' && (
            <div className="grid gap-2.5">
              <label className="mb-0 text-xs text-control" htmlFor="material-import-title">新材料标题</label>
              <input
                id="material-import-title" aria-label="新材料标题"
                placeholder="给这份材料一个标题"
                disabled={importBusy}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                className="rounded-xl"
              />
              <label className="mb-0 text-xs text-control" htmlFor="material-import-content">新材料内容</label>
              <textarea
                id="material-import-content" aria-label="新材料内容"
                rows={4}
                placeholder="粘贴要保存的材料正文…"
                disabled={importBusy}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                className="rounded-xl"
              />
            </div>
          )}

          {importKind === 'url' && (
            <div className="grid gap-2">
              <label className="mb-0 text-xs text-control" htmlFor="material-import-url">公开网页地址</label>
              <input
                id="material-import-url" aria-label="公开网页地址"
                type="url"
                placeholder="https://…"
                disabled={importBusy}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                className="rounded-xl"
              />
              <p className="m-0 text-xs text-muted">
                后台抓取并保存公开网页正文。输入框中的草稿会保留。
              </p>
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-3">
          {notice && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#eef5f2] px-3 py-2 text-xs text-brand"
            >
              <span>{notice.text}</span>
              {notice.runId && (
                <Link
                  to={`/runs/${encodeURIComponent(notice.runId)}`}
                  state={returnLinkState(location, '返回对话')}
                  onClick={onClose}
                  className="font-medium underline"
                >
                  查看任务进度 →
                </Link>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative min-w-0 flex-1">
              <input
                autoFocus
                type="search"
                aria-label="搜索已有材料"
                className="rounded-full bg-canvas py-2 pr-9 pl-3.5 text-sm"
                placeholder="搜索已有材料"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Search
                className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted"
                size={15}
                aria-hidden="true"
              />
            </div>
            <Button
              type="button"
              className="button-secondary rounded-full text-xs"
              disabled={outerBusy || !composerReady}
              onClick={() => {
                setImportError('');
                setNotice(null);
                setImporting(true);
              }}
            >
              <Plus size={14} aria-hidden="true" /> 导入材料
            </Button>
          </div>
          <div className="scrollbar-subtle grid max-h-64 gap-1.5 overflow-y-auto pr-0.5">
            {visibleMaterials.map((source) => {
              const checked = selected.includes(source.id);
              return (
                <label
                  key={source.id}
                  className={`check m-0 flex-row items-center gap-2.5 rounded-xl border px-3 py-2 font-normal transition-colors ${
                    checked
                      ? 'border-[#cde0d8] bg-[#eef5f2]'
                      : 'border-transparent bg-canvas/60 hover:bg-canvas'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selected, source.id]
                          : selected.filter((id) => id !== source.id),
                      )
                    }
                  />
                  <span className="min-w-0 flex-1 text-sm text-ink [overflow-wrap:anywhere]">
                    {source.title}
                  </span>
                  <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] text-muted">
                    {kindLabels[source.kind] ?? source.kind}
                  </span>
                </label>
              );
            })}
            {!visibleMaterials.length && (
              <p className="py-6 text-center text-sm text-muted">
                {query ? '没有匹配的材料。' : '还没有可选材料，点右上角「导入材料」即可就地添加。'}
              </p>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
