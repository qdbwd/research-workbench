import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Loading } from '../../shared/ui/components';
import { Retry } from '../sources/AssetControls';
import { PolicyForm } from '../sources/DownloadForms';
import { policy, root, type Settings, type Inventory } from '../sources/assets';

// 仅在接入页挂载。读取实时用量不需要遍历资产仓或订阅下载队列。
export function DownloadPolicyPanel({ refreshSignal }: { refreshSignal: number }) {
  const { hash } = useLocation();
  const { refresh } = useWorkspace();
  const [tick, bump] = useState(0);
  const [notice, tell] = useState('');
  const reload = () => bump((n) => n + 1);
  const settings = useResource<Settings>(policy, refreshSignal + tick);
  const inventory = useResource<Inventory>(root + '?limit=1', refreshSignal + tick);
  const initial = settings.data;
  const ready = Array.isArray(initial?.allowed_domains);
  const quota = inventory.data?.quota;
  const error =
    settings.error ||
    inventory.error ||
    (!settings.loading && !ready
      ? '下载策略不可用'
      : !inventory.loading && !quota
        ? '无法读取实时配额'
        : '');
  useEffect(() => {
    if (hash === '#download-policy') document.getElementById('download-policy')?.scrollIntoView?.();
  }, [hash, ready]);
  return (
    <section
      id="download-policy"
      aria-label="受控下载策略"
      className="card min-w-0 scroll-mt-3 rounded-xl border border-line bg-white p-5 max-md:p-4"
    >
      {error && <Retry error={error} retry={reload} />}
      {notice && (
        <p role="status" className="text-sm text-brand">
          {notice}
        </p>
      )}
      {initial && ready ? (
        <PolicyForm
          initial={initial}
          tell={tell}
          data={{
            quota,
            offline: !initial.downloads_enabled,
            reload,
            changed: () => {
              reload();
              refresh();
            },
          }}
        />
      ) : (
        !error && <Loading />
      )}
    </section>
  );
}
