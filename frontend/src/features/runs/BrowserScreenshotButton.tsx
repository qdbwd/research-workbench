import { useState } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';
import { Dialog } from '../../shared/ui/Dialog';

export function BrowserScreenshotButton({ runId, artifactId }: { runId: string; artifactId: string }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState<{ workspace_path: string; viewer_url: string } | null>(null);

  async function saveToWorkspace() {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const response = await send<{ workspace_path: string; viewer_url: string }>(
        `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/promote`,
        { target: 'workspace' },
      );
      setSaved(response);
    } catch (failure) {
      setSaveError(messageOf(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        className="button-secondary small text-xs"
        onClick={() => {
          setFailed(false);
          setSaveError('');
          setOpen(true);
        }}
      >
        查看取证截图 (PNG)
      </Button>
      {open && (
        <Dialog
          title="取证截图预览"
          busy={saving}
          onClose={() => { if (!saving) setOpen(false); }}
          footer={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!failed && !saved && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => void saveToWorkspace()}
                >
                  {saving ? '正在保存…' : '保存到工作区'}
                </Button>
              )}
              {saved && (
                <Link
                  className="button button-secondary button-compact text-xs"
                  to={saved.viewer_url}
                  onClick={() => setOpen(false)}
                >
                  已保存到工作区 · 查看文件 →
                </Link>
              )}
              <Button
                type="button"
                className="button-secondary"
                disabled={saving}
                onClick={() => setOpen(false)}
              >
                关闭预览
              </Button>
            </div>
          }
        >
          <ErrorBox message={saveError} />
          {failed ? (
            <p role="alert" className="m-0 text-danger">
              截图暂无法加载（可能因网络异常，或该运行过程缓存已超过 30 天自动清理）。
            </p>
          ) : (
            <img
              className="mx-auto block h-auto max-h-[65dvh] max-w-full rounded-lg border border-line object-contain"
              alt="浏览器取证截图"
              onError={() => setFailed(true)}
              src={`/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/image`}
            />
          )}
        </Dialog>
      )}
    </>
  );
}
