import { storeImageBytes } from './imageBytes';
import { api } from '../../../shared/api/api';
import type { ChatAttachmentView } from '../../../shared/types/types';

export type DraftImage = ChatAttachmentView & {
  /** Persistent local media key, or bytes of an unsaved inline (legacy) edit. */
  file?: string | ArrayBuffer;
  staged?: true;
  borrowed?: true;
};
export type VisionLimits = {
  supports_vision?: boolean;
  max_image_bytes?: number;
  max_images_per_message?: number;
  allowed_image_mime_types?: string[];
};
export const allowedImageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const maxImages = (limits?: VisionLimits | null) =>
  Math.min(5, Math.max(0, limits?.max_images_per_message ?? 5));
export function selectImages(files: File[], current: number, limits?: VisionLimits | null) {
  const accepted: File[] = [],
    errors: string[] = [];
  const formats = limits?.allowed_image_mime_types ?? allowedImageTypes;
  const bytes = limits?.max_image_bytes ?? 10485760,
    cap = maxImages(limits);
  for (const f of files) {
    if (limits?.supports_vision === false) {
      errors.push('当前模型不支持看图，无法添加图片。');
      break;
    }
    const reason = !formats.includes(f.type)
      ? '仅支持 PNG、JPEG、WebP、GIF 图片'
      : f.size > bytes
        ? '超过 ' + bytes / 1048576 + ' MiB 限制'
        : current + accepted.length >= cap
          ? '单条消息最多附加 ' + cap + ' 张图片'
          : '';
    if (reason) {
      errors.push(f.name + '：' + reason);
      continue;
    }
    accepted.push(f);
  }
  return { accepted, errors };
}
export async function localImage(f: File, persist = true): Promise<DraftImage> {
  const file = await new Promise<ArrayBuffer>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result as ArrayBuffer);
    r.onerror = () => fail(r.error);
    r.readAsArrayBuffer(f);
  });
  const id = 'local:' + crypto.randomUUID();
  if (persist) await storeImageBytes(id, file);
  return {
    id,
    kind: 'image',
    filename: f.name || 'clipboard-image.png',
    mime_type: f.type,
    bytes_size: f.size,
    width: 0,
    height: 0,
    url: '',
    file: persist ? id : file,
  };
}
export function safeImageEndpoint(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/api/') || path.includes('\\') || Array.from(path).some(c => c.charCodeAt(0) < 32))
    return false;
  try {
    const u = new URL(path, window.location.origin);
    return u.origin === window.location.origin && u.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}
export async function uploadImage(
  cid: string,
  file: Blob,
  name: string,
  signal?: AbortSignal,
): Promise<DraftImage> {
  const form = new FormData();
  form.append('file', file, name);
  const a = await api<ChatAttachmentView & { status: string; conversation_id: string }>(
    '/api/conversations/' + encodeURIComponent(cid) + '/attachments',
    { method: 'POST', body: form, signal },
  );
  if (a.conversation_id !== cid || a.status !== 'staged' || !a.id || !safeImageEndpoint(a.url))
    throw new Error('图片上传回执不完整。');
  return {
    id: a.id,
    kind: 'image',
    filename: a.filename,
    mime_type: a.mime_type,
    bytes_size: a.bytes_size,
    width: a.width,
    height: a.height,
    url: a.url,
    staged: true,
  };
}
export function deleteImage(cid: string, id: string, signal?: AbortSignal) {
  return api(
    '/api/conversations/' + encodeURIComponent(cid) + '/attachments/' + encodeURIComponent(id),
    { method: 'DELETE', signal },
  );
}
