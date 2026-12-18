import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { ApiError, messageOf } from '../../../shared/api/api';
import { forgetImageBytes } from './imageBytes';
import { limitWrites } from '../drafts/writeCooldown';
import {
  deleteImage,
  localImage,
  maxImages,
  selectImages,
  uploadImage,
  type DraftImage,
  type VisionLimits,
} from './attachments';

export function useImageEditor(params: {
  scope: string;
  value: DraftImage[];
  change: (items: DraftImage[]) => void;
  owner?: string;
  keepIds?: string[];
  limits?: VisionLimits | null;
  locked?: boolean;
  history?: boolean;
  canAdd?: boolean;
  addDisabledReason?: string;
  transient?: boolean;
}) {
  const { scope, value, change, owner, keepIds = [], limits, locked, history, canAdd = true, addDisabledReason, transient = false } = params;
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [drag, setDrag] = useState(false);
  const [pending, setPending] = useState<string>(),
    [transition, setTransition] = useState(false);
  const previousVision = useRef<boolean | undefined>(limits?.supports_vision);
  const input = useRef<HTMLInputElement>(null),
    current = useRef(value),
    changing = useRef(false),
    active = useRef(new AbortController());
  const dragDepth = useRef(0);
  current.current = value;
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    changing.current = false;
    setError('');
    setBusy(false);
    setDrag(false);
    setPending(undefined);
    dragDepth.current = 0;
    setTransition(false);
    previousVision.current = undefined;
    return () => controller.abort();
  }, [scope]);
  useEffect(() => {
    const now = limits?.supports_vision;
    if (now === false && previousVision.current === true) setTransition(true);
    if (now === true) setTransition(false);
    if (now !== undefined) previousVision.current = now;
  }, [limits?.supports_vision, scope]);
  const supported = limits?.supports_vision !== false,
    max = maxImages(limits);
  const update = (items: DraftImage[]) => {
    current.current = items;
    change(items);
  };
  const mark = (e: unknown) => {
    if (e instanceof ApiError && e.status === 429) limitWrites(e.retryAfterSeconds);
    return messageOf(e);
  };
  async function add(files: File[]) {
    if (!files.length || locked || changing.current) return;
    if (!canAdd) return;
    const { accepted, errors } = selectImages(files, current.current.length, limits);
    const signal = active.current.signal;
    changing.current = true;
    setBusy(true);
    setError(errors.join('；'));
    try {
      for (const file of accepted) {
        const image = await localImage(file, !transient);
        if (signal.aborted) { await forgetImageBytes(image.file); return; }
        update([...current.current, image]);
        setPending(image.id);
        if (owner) {
          try {
            const result = await uploadImage(owner, file, image.filename, signal);
            if (signal.aborted) return;
            update(current.current.map((item) => (item.id === image.id ? result : item)));
          } catch (e) {
            if (signal.aborted) return;
            update(current.current.filter((item) => item.id !== image.id));
            errors.push(image.filename + '：' + mark(e));
            setError(errors.join('；'));
          }
        }
      }
    } catch (e) {
      if (!signal.aborted) setError([...errors, mark(e)].join('；'));
    } finally {
      if (!signal.aborted) {
        changing.current = false;
        setBusy(false);
        setPending(undefined);
      }
    }
  }
  async function remove(items: DraftImage[]) {
    if (locked || changing.current) return;
    changing.current = true;
    setBusy(true);
    const signal = active.current.signal;
    const errors: string[] = [];
    try {
      for (const item of items) {
        try {
          if (owner && !item.file && !item.borrowed && !keepIds.includes(item.id))
            await deleteImage(owner, item.id, signal);
        } catch (e) {
          if (!(e instanceof ApiError && (e.status === 404 || e.code === 'attachment_already_attached'))) {
            errors.push(mark(e));
            continue;
          }
        }
        if (signal.aborted) return;
        update(current.current.filter((x) => x.id !== item.id));
      }
      if (!signal.aborted) setError(errors.join('；'));
    } finally {
      if (!signal.aborted) {
        changing.current = false;
        setBusy(false);
      }
    }
  }
  function paste(event: ClipboardEvent) {
    const dt = event.clipboardData;
    const files = Array.from(dt.files ?? []);
    if (!files.length)
      for (const it of Array.from(dt.items ?? [])) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
    if (files.length) {
      event.preventDefault();
      void add(files);
    }
  }
  const dragProps = {
    onDragEnter: (e: DragEvent) => {
      if (!e.dataTransfer.types?.includes('Files')) return;
      e.preventDefault();
      dragDepth.current++;
      setDrag(true);
    },
    onDragOver: (e: DragEvent) => {
      if (e.dataTransfer.types?.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = canAdd && supported && !locked ? 'copy' : 'none';
      }
    },
    onDragLeave: (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDrag(false);
    },
    onDrop: (e: DragEvent) => {
      dragDepth.current = 0;
      setDrag(false);
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      void add(Array.from(e.dataTransfer.files));
    },
  };
  return {
    value,
    error,
    setError,
    busy,
    pending,
    drag,
    dragProps,
    paste,
    add,
    remove,
    input,
    canAdd,
    addDisabledReason,
    pick: () => { if (canAdd && supported && !locked && !busy) input.current?.click(); },
    supported,
    max,
    locked,
    showNeutral: !supported && !value.length && (history || transition),
  };
}
export type ImageEditor = ReturnType<typeof useImageEditor>;
