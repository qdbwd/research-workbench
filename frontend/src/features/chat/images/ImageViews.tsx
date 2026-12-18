import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ChevronLeft,
  ChevronRight,
  Plus,
  X,
  Image as Picture,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { safeImageEndpoint, allowedImageTypes, type DraftImage } from './attachments';
import { readImageBytes } from './imageBytes';
import type { ImageEditor } from './useImageEditor';
import './images.css';

export type GalleryImage = DraftImage & { objectUrl?: string };
function useSource(image: GalleryImage) {
  const [local, setLocal] = useState<{ file: string | ArrayBuffer; url?: string }>();
  useEffect(() => {
    const file = image.file;
    if (!file || !URL.createObjectURL) return;
    let disposed = false;
    let url: string | undefined;
    void readImageBytes(file).then(bytes => {
      if (disposed) return;
      url = URL.createObjectURL(new Blob([bytes], { type: image.mime_type }));
      setLocal({ file, url });
    }).catch(() => { if (!disposed) setLocal({file}); });
    return () => { disposed = true; if (url) URL.revokeObjectURL(url); };
  }, [image.file, image.mime_type]);
  return image.file
    ? local?.file === image.file
      ? local.url
      : undefined
    : (image.objectUrl ?? (safeImageEndpoint(image.url) ? image.url : undefined));
}
function Photo({ image }: { image: GalleryImage }) {
  const src = useSource(image);
  const [failed, setFailed] = useState<string>();
  return src && src === failed
    ? <span className="inline-block p-2 text-xs text-muted" role="img" aria-label={image.filename + ' 暂不可用'}>图片暂不可用</span>
    : <img src={src} alt={image.filename} loading="lazy" onError={() => setFailed(src)} />;
}
export function Lightbox({
  images,
  initial,
  trigger,
  close,
}: {
  images: GalleryImage[];
  initial: number;
  trigger: HTMLElement | null;
  close: () => void;
}) {
  const [pos, setPos] = useState(initial);
  const index = Math.min(pos, images.length - 1);
  const image = images[index];
  const src = useSource(image);
  const ref = useRef<HTMLDialogElement>(null),
    button = useRef<HTMLButtonElement>(null);
  const [dims, setDims] = useState<{ id: string; w: number; h: number }>();
  useEffect(() => {
    const d = ref.current!;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    d.showModal();
    button.current?.focus();
    return () => {
      d.close();
      document.body.style.overflow = previousOverflow;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [trigger]);
  const move = (dir: number) => setPos((i) => (i + images.length + dir) % images.length);
  const w = image.width || (dims?.id === image.id && dims.w),
    h = image.height || (dims?.id === image.id && dims.h);
  return createPortal(
    <dialog
      ref={ref}
      aria-label="大图预览"
      className="vision-lightbox"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        if (images.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          move(e.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
    >
      <div className="lightbox-head">
        <div className="lightbox-info">
          <strong className="lightbox-name">{image.filename}</strong>
          <span className="lightbox-sub tabular-nums">
            {index + 1} / {images.length} · {w && h ? w + ' × ' + h : '读取尺寸中'} ·{' '}
            {image.bytes_size >= 1048576
              ? (image.bytes_size / 1048576).toFixed(1) + ' MiB'
              : Math.ceil(image.bytes_size / 1024) + ' KiB'}
          </span>
        </div>
        <a
          className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line px-2 py-1 text-xs text-control"
          href={src}
          download={image.filename}
        >
          <ArrowDownToLine size={14} />
          下载原图
        </a>
        <button
          type="button"
          ref={button}
          className="vision-icon"
          aria-label="关闭大图预览"
          onClick={close}
        >
          <X size={16} />
        </button>
      </div>
      <div className="lightbox-stage">
        {images.length > 1 && (
          <button
            type="button"
            className="lb-nav prev"
            aria-label="上一张"
            onClick={() => move(-1)}
          >
            <ChevronLeft size={18} />
          </button>
        )}
        <img
          src={src}
          alt={image.filename}
          onLoad={(e) =>
            setDims({
              id: image.id,
              w: e.currentTarget.naturalWidth,
              h: e.currentTarget.naturalHeight,
            })
          }
        />
        {images.length > 1 && (
          <button type="button" className="lb-nav next" aria-label="下一张" onClick={() => move(1)}>
            <ChevronRight size={18} />
          </button>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
export function Gallery({
  items,
  editor,
  noText = false,
  label = '待发送图片附件',
}: {
  items: GalleryImage[];
  editor?: ImageEditor;
  noText?: boolean;
  label?: string;
}) {
  const [preview, setPreview] = useState<{ id: string; trigger: HTMLElement }>();
  const at = items.findIndex((x) => x.id === preview?.id);
  if (!items.length) return null;
  return (
    <>
      <div
        className={
          editor
            ? 'staged-strip'
            : 'bubble-img-grid cols-' + Math.min(items.length, 3) + (noText ? ' no-text' : '')
        }
        aria-label={editor ? label : '消息图片'}
      >
        {items.map((image) => (
          <div
            className={
              editor
                ? 'staged-thumb' + (editor.pending === image.id ? ' uploading' : '')
                : 'min-w-0'
            }
            key={image.id}
          >
            <button
              type="button"
              className={editor ? 'staged-thumb-btn' : 'bubble-img-btn'}
              aria-label={'大图预览：' + image.filename}
              onClick={(e) => setPreview({ id: image.id, trigger: e.currentTarget })}
            >
              <Photo image={image} />
              {!editor && <span className="img-zoom-hint">大图预览</span>}
            </button>
            {editor && (
              <>
                {editor.pending === image.id && (
                  <div className="staged-spinner">
                    <span className="spinner-ring" />
                  </div>
                )}
                <button
                  type="button"
                  className="staged-remove"
                  disabled={editor.locked || editor.busy}
                  aria-label={'移除图片 ' + image.filename}
                  onClick={() => void editor.remove([image])}
                >
                  <X size={12} />
                </button>
              </>
            )}
          </div>
        ))}
        {editor && (
          <>
            {editor.canAdd && items.length < editor.max && (
              <button
                type="button"
                disabled={!editor.supported || editor.busy || editor.locked}
                onClick={editor.pick}
                className="staged-add-more"
              >
                <Plus size={15} />
                添加
              </button>
            )}
            <span className="staged-meta tabular-nums">
              已附 {items.length} / {editor.max} 张 · 仅本会话
            </span>
          </>
        )}
      </div>
      {at >= 0 && preview && (
        <Lightbox
          initial={at}
          images={items}
          trigger={preview.trigger}
          close={() => setPreview(undefined)}
        />
      )}
    </>
  );
}
export function EditorImages({
  editor: e,
  inline = false,
  researchStart = false,
  queueEdit = false,
}: {
  editor: ImageEditor;
  inline?: boolean;
  researchStart?: boolean;
  queueEdit?: boolean;
}) {
  return (
    <>
      <input
        type="file"
        hidden
        multiple
        ref={e.input}
        disabled={!e.canAdd || !e.supported || e.busy || e.locked}
        aria-label={inline ? '编辑选择图片文件' : '选择图片文件'}
        accept={allowedImageTypes.join(',')}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void e.add(files);
        }}
      />
      {queueEdit && <p className="banner-neutral">{e.addDisabledReason}</p>}
      {researchStart && e.value.length > 0 && <div role="alert" className="banner-warn">
        <span className="flex-1">{e.addDisabledReason}</span>
        <button type="button" className="vision-quiet" disabled={e.busy || e.locked} onClick={()=>void e.remove(e.value)}>移除全部图片</button>
      </div>}
      {!researchStart && !e.supported && e.value.length > 0 && (
        <div role="alert" className="banner-warn">
          <span className="flex-1">
            当前模型不支持看图，请移除{inline ? '原消息中的' : '待发'}
            图片后再发送纯文本，或切换支持看图的模型。
          </span>
          <button
            type="button"
            className="vision-quiet"
            disabled={e.busy || e.locked}
            onClick={() => void e.remove(e.value)}
          >
            {inline ? '移除原图' : '移除全部图片'}
          </button>
        </div>
      )}
      {e.showNeutral && (
        <p role="status" className="banner-neutral">
          当前模型不支持看图；历史消息中的图片在纯文本续聊时自动转为文字说明。
        </p>
      )}
      <Gallery editor={e} items={e.value} />
      {inline && !e.value.length && (
        <button
          type="button"
          className="vision-quiet"
          disabled={!e.supported || e.busy || e.locked}
          onClick={e.pick}
        >
          <Plus size={14} />
          加图
        </button>
      )}
      {e.error && (
        <div role="alert" className="banner-err">
          <span>{e.error}</span>
          <button type="button" onClick={() => e.setError('')} aria-label="关闭图片错误">
            <X size={14} />
          </button>
        </div>
      )}
      {e.drag && e.canAdd && (
        <div aria-hidden="true" className={'vision-drop' + (!e.supported ? ' denied' : '')}>
          <Picture size={18} />
          {e.supported ? '松开即可添加图片' : '当前模型不支持看图，无法拖入图片'}
        </div>
      )}
    </>
  );
}
