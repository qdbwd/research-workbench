import './skill-editor.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading, Markdown } from '../../shared/ui/components';
import type {
  SkillContentUpdateRequest,
  SkillContentUpdateResult,
  SkillDetail,
  SkillEntry,
} from './types';

const main = 'SKILL.md';
const action = 'max-md:min-h-9';
type Snapshot = { detail: SkillDetail; path: string; body: string };
type Props = { skill: SkillEntry; onClose: () => void; onSaved: (message: string) => void };

async function readFile(
  url: string,
  path: string,
  signal: AbortSignal,
  known?: SkillDetail,
): Promise<Snapshot> {
  const detail = known ?? (await api<SkillDetail>(url, { signal }));
  if (path === main) return { detail, path, body: detail.body };
  const data = await api<{ path: string; content: string | null; binary: boolean }>(
    url + '/resource?path=' + encodeURIComponent(path),
    { signal },
  );
  if (data.binary || data.content === null || data.path !== path)
    throw new Error('这份文档无法作为 Markdown 正文编辑。');
  return { detail, path, body: data.content };
}

/** 仅展示从真实服务端读到的变化，不把本地草稿或未经比较的文字伪装成差异。 */
function changedLines(a: Snapshot, b: Snapshot): string {
  if (a.body === b.body) {
    return a.path === main && a.detail.description !== b.detail.description
      ? '用途说明：' + b.detail.description
      : '当前文件正文未变，技能状态或包内其他文件已有更新。';
  }
  const left = a.body.split('\n'),
    right = b.body.split('\n');
  let start = 0,
    endA = left.length,
    endB = right.length;
  while (start < endA && start < endB && left[start] === right[start]) start++;
  while (endA > start && endB > start && left[endA - 1] === right[endB - 1]) {
    endA--;
    endB--;
  }
  const removed = left.slice(start, Math.min(endA, start + 3)),
    added = right.slice(start, Math.min(endB, start + 3));
  return [
    ...removed.map((s) => '− ' + s),
    ...added.map((s) => '+ ' + s),
    ...(endA - start > 3 || endB - start > 3 ? ['…'] : []),
  ]
    .join('\n')
    .slice(0, 1600);
}

export function SkillEditorDialog({ skill, onClose, onSaved }: Props) {
  const url = '/api/skills/' + encodeURIComponent(skill.name);
  const [original, setOriginal] = useState<Snapshot | null>(null);
  const [body, setBody] = useState(''),
    [description, setDescription] = useState('');
  const [path, setPath] = useState(main),
    [preview, setPreview] = useState(false);
  const [loading, setLoading] = useState(true),
    [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(''),
    [writeError, setWriteError] = useState('');
  const [conflict, setConflict] = useState(false),
    [comparison, setComparison] = useState('');
  const [copyNotice, setCopyNotice] = useState(''),
    [loadedDiff, setLoadedDiff] = useState('');
  const [discard, setDiscard] = useState<{ next?: string } | null>(null);
  const [touchBody, setTouchBody] = useState(false),
    [touchDesc, setTouchDesc] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null),
    descRef = useRef<HTMLInputElement>(null);
  const focusBody = useRef(false),
    reader = useRef<AbortController | null>(null);
  const savingRef = useRef(false),
    writer = useRef<AbortController | null>(null);
  const current = useRef<Snapshot | null>(null);
  const isMain = path === main;
  const dirty = Boolean(
    original &&
    original.path === path &&
    (body !== original.body || (isMain && description !== original.detail.description)),
  );
  const descLength = Array.from(description).length;
  const badDesc = isMain && (!description.trim() || descLength > 1024),
    badBody = !body.trim();
  const canSave = dirty && !saving && !loading && !loadError && !conflict;
  const files =
    original?.detail.resources.filter((r) => !r.binary && r.path.toLowerCase().endsWith('.md')) ??
    [];

  const load = useCallback(
    async (next: string, refresh = false) => {
      reader.current?.abort();
      const ctl = new AbortController();
      reader.current = ctl;
      const before = current.current;
      setLoading(true);
      setLoadError('');
      setPath(next);
      setDiscard(null);
      try {
        const result = await readFile(url, next, ctl.signal, refresh ? undefined : before?.detail);
        if (ctl.signal.aborted) return;
        setOriginal(result);
        current.current = result;
        setBody(result.body);
        setDescription(result.detail.description);
        setPreview(false);
        setTouchBody(false);
        setTouchDesc(false);
        setConflict(false);
        setComparison('');
        setCopyNotice('');
        setWriteError('');
        setLoadedDiff(
          refresh && before && before.path === next ? changedLines(before, result) : '',
        );
      } catch (failure) {
        if (!ctl.signal.aborted) setLoadError(messageOf(failure));
      } finally {
        if (!ctl.signal.aborted) setLoading(false);
      }
    },
    [url],
  );
  useEffect(() => {
    void load(main);
    return () => {
      reader.current?.abort();
      writer.current?.abort();
    };
  }, [load]);
  useEffect(() => {
    if (!preview && focusBody.current && bodyRef.current) {
      focusBody.current = false;
      bodyRef.current.focus();
    }
  }, [preview]);
  function editAndFocus() {
    if (preview) {
      focusBody.current = true;
      setPreview(false);
    } else bodyRef.current?.focus();
  }
  function leave(next?: string) {
    if (savingRef.current || next === path) return;
    if (dirty) setDiscard({ next });
    else if (next) void load(next, conflict);
    else onClose();
  }
  function confirmDiscard() {
    const next = discard?.next;
    setDiscard(null);
    if (next) void load(next, conflict);
    else onClose();
  }
  async function save() {
    if (!original || !canSave || savingRef.current) return;
    setTouchBody(true);
    setTouchDesc(true);
    if (badDesc) {
      descRef.current?.focus();
      return;
    }
    if (badBody) {
      editAndFocus();
      return;
    }
    const ctl = new AbortController();
    writer.current = ctl;
    savingRef.current = true;
    setSaving(true);
    setWriteError('');
    setDiscard(null);
    try {
      const data = await send<SkillContentUpdateResult>(
        url + '/content',
        {
          expected_revision: original.detail.revision,
          path,
          content: body,
          ...(isMain ? { description: description.trim() } : {}),
        } satisfies SkillContentUpdateRequest,
        'PATCH',
        ctl.signal,
      );
      if (!ctl.signal.aborted)
        onSaved(
          data.changed
            ? '已保存「' + skill.display_name + '」的 ' + data.path + '，新任务将使用最新正文。'
            : '内容未修改，无需重新保存。',
        );
    } catch (failure) {
      if (ctl.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 409) {
        setConflict(true);
        reader.current?.abort();
        const check = new AbortController();
        reader.current = check;
        void readFile(url, path, check.signal)
          .then((s) => {
            if (!check.signal.aborted) setComparison(changedLines(original, s));
          })
          .catch(() => {
            if (!check.signal.aborted) setComparison('暂时无法读取服务端最新内容。');
          });
      } else setWriteError(messageOf(failure));
    } finally {
      savingRef.current = false;
      if (!ctl.signal.aborted) setSaving(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        isMain && description !== original?.detail.description
          ? '用途说明：' + description + '\n\n' + body
          : body,
      );
      setCopyNotice('已复制本地草稿。');
    } catch {
      setCopyNotice('复制失败，请选中本地草稿后手动复制。');
    }
  }
  const footerStatus = loading
    ? '正在加载技能正文…'
    : saving
      ? '正在保存…'
      : conflict
        ? '服务端版本已更新，请先加载最新内容后再提交'
        : dirty
          ? '有未保存的本地改动（Ctrl/Cmd + Enter 快捷保存）'
          : '内容未修改';
  const chooser = files.length > 1 && (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-[12.5px] font-semibold">编辑文件</span>
        <Select
          aria-label="编辑文件"
          className="min-w-0 max-w-full"
          value={path}
          onValueChange={leave}
          disabled={saving}
        >
          {files.map((f) => (
            <Select.Option key={f.path} value={f.path}>
              {f.path}
            </Select.Option>
          ))}
        </Select>
      </div>
      <span className="text-xs text-muted">包内其他非 Markdown 资源保持原样</span>
    </div>
  );
  return (
    <Dialog
      title={'编辑技能：' + skill.display_name}
      size="wide"
      neutralBackdrop
      busy={saving}
      onClose={() => leave()}
      headerActions={
        <>
          <code className="max-w-full break-all text-[11.5px] text-muted">{skill.name}</code>
          {dirty && <StatusPill tone="warning">有未保存修改</StatusPill>}
        </>
      }
      footer={
        <div className="grid w-full min-w-0 gap-2">
          {discard && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs text-control"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                当前有未保存修改，确定放弃{discard.next ? '并切换到 ' + discard.next : '并关闭'}？
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  compact
                  className={action}
                  onClick={() => setDiscard(null)}
                >
                  继续编辑
                </Button>
                <Button variant="danger" compact className={action} onClick={confirmDiscard}>
                  确认放弃
                </Button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-xs text-muted">{footerStatus}</span>
            <div className="ml-auto flex items-center gap-2">
              <Button
                variant="secondary"
                compact
                className={action}
                disabled={saving}
                onClick={() => leave()}
              >
                取消
              </Button>
              <Button compact className={action} disabled={!canSave} onClick={() => void save()}>
                {saving ? '保存中…' : '保存修改'}
              </Button>
            </div>
          </div>
        </div>
      }
    >
      <div className="skill-editor-fields grid min-w-0 gap-3.5">
        {(loading || !!loadError) && chooser}
        {loading && <Loading />}
        {!!loadError && (
          <div>
            <ErrorBox message={loadError} />
            <Button variant="secondary" compact onClick={() => void load(path, conflict)}>
              重新加载
            </Button>
          </div>
        )}
        {!loading && !loadError && original && (
          <>
            {conflict && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#f5c2c0] bg-[#fef2f2] p-3">
                  <span role="alert" className="text-xs text-danger">
                    该技能在别处或后台复盘中已有更新，你的本地草稿已完整保留。
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      compact
                      className={action}
                      onClick={() => void copy()}
                    >
                      复制我的草稿
                    </Button>
                    <Button
                      variant="secondary"
                      compact
                      className={action}
                      onClick={() => void load(path, true)}
                    >
                      放弃草稿并加载最新内容
                    </Button>
                  </div>
                </div>
                {copyNotice && (
                  <p role="status" className="m-0 text-xs text-control">
                    {copyNotice}
                  </p>
                )}
              </div>
            )}
            {(comparison || loadedDiff) && (
              <section className="overflow-hidden rounded-lg border border-line">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas px-3 py-2 text-xs font-semibold [overflow-wrap:anywhere]">
                  {comparison ? '服务端最新变更预览' : '已加载服务端最新内容'}（{path}）
                  {loadedDiff && (
                    <Button variant="secondary" compact onClick={() => setLoadedDiff('')}>
                      收起
                    </Button>
                  )}
                </div>
                <pre className="m-0 whitespace-pre-wrap p-3 text-xs text-control [overflow-wrap:anywhere]">
                  {comparison || loadedDiff}
                </pre>
              </section>
            )}
            {!!writeError && (
              <div>
                <ErrorBox message={writeError} />
                <Button variant="secondary" compact disabled={!canSave} onClick={() => void save()}>
                  重试保存
                </Button>
              </div>
            )}
            {chooser}
            {isMain && (
              <div>
                <label
                  htmlFor="skill-online-description"
                  className="mb-1.5 flex flex-row items-center justify-between gap-2 text-[12.5px] font-semibold"
                >
                  用途说明{' '}
                  <span className="font-normal tabular-nums text-muted">{descLength} / 1024</span>
                </label>
                <input
                  ref={descRef}
                  id="skill-online-description"
                  aria-label="用途说明"
                  value={description}
                  disabled={saving}
                  aria-invalid={touchDesc && badDesc}
                  aria-describedby={touchDesc && badDesc ? 'skill-purpose-error' : undefined}
                  className={
                    'w-full rounded-lg px-3 py-2 text-[13px] ' +
                    (touchDesc && badDesc ? 'border-danger' : 'border-line')
                  }
                  onBlur={() => setTouchDesc(true)}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    if (e.target.value.trim() && Array.from(e.target.value).length <= 1024)
                      setTouchDesc(false);
                  }}
                />
                {touchDesc && badDesc && (
                  <p
                    id="skill-purpose-error"
                    role="alert"
                    className="mb-0 mt-1 text-xs text-danger"
                  >
                    用途说明不能为空且不超过 1024 字符。
                  </p>
                )}
              </div>
            )}
            <div className="min-w-0">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 text-[12.5px] font-semibold [overflow-wrap:anywhere]">
                  {isMain ? '技能正文（Markdown）' : '文档正文（' + path + '）'}
                </span>
                <div
                  role="group"
                  aria-label="编辑视图"
                  className="inline-flex rounded-lg border border-line bg-canvas p-0.5"
                >
                  {['编辑', '实时预览'].map((s, i) => (
                    <button
                      key={s}
                      type="button"
                      aria-pressed={preview === (i === 1)}
                      className={
                        'rounded-md px-2.5 py-1 text-xs max-md:min-h-9 ' +
                        (preview === (i === 1)
                          ? 'bg-white font-semibold text-brand shadow-sm'
                          : 'text-muted')
                      }
                      onClick={() => (i ? setPreview(true) : editAndFocus())}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
              {preview ? (
                <div className="min-h-[270px] min-w-0 rounded-xl border border-line bg-canvas px-4 py-3.5 [overflow-wrap:anywhere]">
                  <Markdown text={body} />
                </div>
              ) : (
                <textarea
                  ref={bodyRef}
                  aria-label="技能正文"
                  disabled={saving}
                  value={body}
                  className={
                    'block min-h-[270px] w-full resize-y rounded-xl px-3.5 py-3 font-mono text-[12.5px] leading-[1.7] ' +
                    (touchBody && badBody ? 'border-danger' : 'border-line')
                  }
                  aria-invalid={touchBody && badBody}
                  aria-describedby={touchBody && badBody ? 'skill-body-error' : undefined}
                  onChange={(e) => {
                    setBody(e.target.value);
                    if (e.target.value.trim()) setTouchBody(false);
                  }}
                  onBlur={() => setTouchBody(true)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      (e.ctrlKey || e.metaKey) &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229
                    ) {
                      e.preventDefault();
                      void save();
                    }
                  }}
                />
              )}
              {touchBody && badBody && (
                <p id="skill-body-error" role="alert" className="mb-0 mt-1 text-xs text-danger">
                  正文内容不能为空。
                </p>
              )}
            </div>
            <p className="m-0 text-xs text-muted">
              保存后立即对新任务生效，进行中的任务继续沿用已冻结快照；不会改变技能启停状态与工具权限。
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}
