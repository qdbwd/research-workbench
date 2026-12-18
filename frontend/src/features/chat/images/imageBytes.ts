/** Image bytes are written once, outside frequently cloned composer rows. A media quota
 * failure rejects just this image; it must never switch the text draft store to memory. */
let opening: Promise<IDBDatabase> | undefined;
function connect(): Promise<IDBDatabase> {
  if (!opening) opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('knowledgeops-composer-images-v1', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('bytes'); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
  }).catch((error) => { opening = undefined; throw error; });
  return opening;
}
async function operate<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await connect();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('bytes', mode);
    const request = action(tx.objectStore('bytes'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('图片暂存失败'));
  });
}
export async function storeImageBytes(id: string, bytes: ArrayBuffer) {
  try { await operate('readwrite', store => store.put(bytes, id)); }
  catch { throw new Error('无法暂存这张图片，请检查浏览器存储空间后重试；其他草稿不受影响。'); }
}
export async function readImageBytes(ref: string | ArrayBuffer): Promise<ArrayBuffer> {
  // Old drafts can still be read until their one-time migration or upload.
  if (typeof ref !== 'string') return ref;
  const bytes = await operate('readonly', store => store.get(ref));
  if (!bytes) throw new Error('找不到暂存的图片，请移除后重新添加。');
  return bytes as ArrayBuffer;
}
export async function forgetImageBytes(ref: string | ArrayBuffer | undefined) {
  if (typeof ref === 'string') await operate('readwrite', store => store.delete(ref));
}
