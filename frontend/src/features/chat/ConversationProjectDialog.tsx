import { useRef, useState } from 'react';
import { messageOf } from '../../shared/api/api';
import type { ConversationProject } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { createConversationProject, patchConversationProject } from './conversationApi';

export function ConversationProjectDialog({ project, onClose, onSaved }: {
  project?: ConversationProject;
  onClose: () => void;
  onSaved: (project: ConversationProject) => void;
}) {
  const [name, setName] = useState(project?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<{ name: string; key: string } | null>(null);
  const inFlight = useRef(false);

  async function save() {
    const nextName = name.trim();
    if (!nextName || inFlight.current) return;
    // 同一名称的重试沿用请求键，名称变化后形成新的创建请求。
    if (request.current?.name !== nextName) request.current = { name: nextName, key: crypto.randomUUID() };
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = project
        ? await patchConversationProject(project.id, { name: nextName })
        : await createConversationProject(nextName, request.current.key);
      onSaved(result);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog title={project ? '编辑项目' : '新建项目'} size="small" onClose={onClose} busy={busy}>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="mb-3">项目名称<input value={name} maxLength={100} autoFocus disabled={busy}
          onChange={(event) => setName(event.target.value)} /></label>
        <ErrorBox message={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy || !name.trim()}>{project ? '保存' : '创建项目'}</Button>
        </div>
      </form>
    </Dialog>
  );
}
