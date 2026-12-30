import { useRef, useState } from 'react';
import { api, ApiError, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import {
  bytes,
  categories,
  GB,
  MB,
  policy,
  providers,
  queue,
  split,
  useAction,
  type Category,
  type Downloads,
  type Job,
  type Settings,
} from './assets';
import { Chips, dialogFields, pair } from './AssetControls';

const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const hint = 'text-xs text-muted';

export function DownloadDialog({
  reading,
  data,
  close,
  queued,
}: {
  reading: boolean;
  data: Downloads;
  close: () => void;
  queued: () => void;
}) {
  const [target, setTarget] = useState<Job['target_domain']>(
    reading ? 'reading_source' : 'compute_asset',
  );
  const [provider, source] = useState<Job['provider']>(reading ? 'direct_url' : 'huggingface');
  const [category, choose] = useState<Category>('dataset');
  const [uri, address] = useState(''),
    [name, rename] = useState(''),
    [notes, note] = useState('');
  const [revision, lock] = useState(''),
    [patterns, filter] = useState('');
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  const direct = provider === 'direct_url',
    paper = target === 'reading_source';
  const action = useAction();
  function submit() {
    const value = uri.trim();
    if (!value || !name.trim()) return action.setError('请完整填写下载地址与展示名称。');
    if (direct) {
      let url: URL;
      try {
        url = new URL(value);
        if (
          !/^https?:\/\/[^/\\\s]/i.test(value) ||
          url.username ||
          url.password ||
          /[\\\s]/.test(value)
        )
          throw Error();
      } catch {
        return action.setError('请填写有效的 http:// 或 https:// 公开直链。');
      }
      if (
        !data.settings.data?.allowed_domains.some(
          (d) => url.hostname === d || url.hostname.endsWith('.' + d),
        )
      )
        return action.setError('403 · 来源域名不在白名单内，请先核对下载策略。');
      if (paper && !/\.(pdf|txt)$/i.test(url.pathname))
        return action.setError('阅读材料仅支持 .pdf / .txt 公开直链。');
    } else if (
      !/^https:\/\/[^/\s]+\/\S+/.test(value) &&
      !/^[-\p{L}\p{N}_][\p{L}\p{N}_.-]*\/[-\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value)
    )
      return action.setError('请填写 org/repo 简写或完整 https:// 仓库地址。');
    const body = {
      target_domain: target,
      provider,
      asset_category: paper ? null : category,
      uri: value,
      display_name: name.trim(),
      notes: notes.trim(),
      revision: direct ? null : revision.trim() || null,
      allow_patterns: direct ? [] : split(patterns),
    };
    const fingerprint = JSON.stringify(body);
    if (retry.current?.fingerprint !== fingerprint)
      retry.current = { fingerprint, key: crypto.randomUUID() };
    const operation_id = retry.current.key;
    void action.run(
      (signal) => send<Job>(queue, { ...body, operation_id }, 'POST', signal),
      queued,
      (e) => {
        if (e instanceof ApiError && e.status === 409) data.reload();
      },
    );
  }
  return (
    <Dialog
      title="新建受控在线下载"
      size="compact"
      neutralBackdrop
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            取消
          </Button>
          <Button
            disabled={!!data.reason || action.busy}
            aria-describedby={data.reason ? 'new-reason' : undefined}
            onClick={submit}
          >
            {action.busy ? '正在预检…' : '加入受控下载队列'}
          </Button>
        </>
      }
    >
      <ErrorBox message={action.error} />
      {data.reason && <div id="new-reason">{data.reason}</div>}
      <fieldset className={dialogFields} disabled={action.busy}>
        <div>
          目标归属分区
          <Chips
            label="目标归属分区"
            value={target}
            options={{
              compute_asset: '数据与模型（供实验挂载）',
              reading_source: '阅读材料（PDF/TXT 入检索）',
            }}
            choose={(k) => {
              setTarget(k);
              if (k === 'reading_source') source('direct_url');
              action.setError('');
            }}
          />
          <span id="target-hint" className={hint}>
            {paper
              ? '入阅读材料仅支持白名单公开直链的 .pdf / .txt（单文件 ≤ 50 MiB）。'
              : '入数据与模型支持 HuggingFace / ModelScope / 白名单公开直链，不进入向量检索。'}
          </span>
        </div>
        <div>
          下载来源
          <Chips
            label="下载来源"
            value={provider}
            options={providers}
            choose={(k) => {
              source(k);
              action.setError('');
            }}
            disabled={(k) => paper && k !== 'direct_url'}
            reason="target-hint"
          />
        </div>
        {!paper && (
          <div>
            资产分类
            <Chips label="资产分类" options={categories} value={category} choose={choose} />
          </div>
        )}
        <label>
          仓库地址或公开直链（必填，须命中白名单域名）
          <input
            className="font-mono"
            maxLength={1500}
            value={uri}
            onChange={(e) => address(e.target.value)}
            placeholder={direct ? 'https://…' : 'org/repo 或 https://…'}
          />
        </label>
        <label>
          展示名称（必填）
          <input value={name} maxLength={200} onChange={(e) => rename(e.target.value)} />
        </label>
        {!direct && (
          <div className={pair}>
            <label>
              锁定分支 / Commit（可选）
              <input
                value={revision}
                maxLength={150}
                onChange={(e) => lock(e.target.value)}
                placeholder="如 main 或 SHA"
              />
            </label>
            <label>
              子集过滤（可选，逗号或换行分隔）
              <textarea
                rows={1}
                value={patterns}
                onChange={(e) => filter(e.target.value)}
                placeholder="如 *.parquet, config.json"
              />
            </label>
          </div>
        )}
        <label>
          用途备注（可选）
          <input
            value={notes}
            maxLength={4000}
            onChange={(e) => note(e.target.value)}
            placeholder="如：用于对比代码生成基线评测"
          />
        </label>
      </fieldset>
    </Dialog>
  );
}

// 表单保留打开时的版本，后台刷新绝不能让旧草稿带上新 revision 覆盖别人的修改。
export function PolicyForm({
  initial,
  data,
  tell,
}: {
  initial: Settings;
  data: Pick<Downloads, 'offline' | 'quota' | 'reload' | 'changed'>;
  tell: (s: string) => void;
}) {
  const [current, set] = useState(initial);
  const [domains, allow] = useState(initial.allowed_domains.join('\n'));
  const [mirror, point] = useState(initial.hf_mirror_url ?? '');
  const [auto, threshold] = useState(String(initial.auto_approve_max_bytes / MB));
  const [quota, limit] = useState(String(initial.vault_quota_bytes / GB));
  const [conflict, flag] = useState(false);
  const action = useAction();
  const used = data.quota ? data.quota.used_bytes + data.quota.reserved_bytes : 0;
  function load(s: Settings) {
    set(s);
    allow(s.allowed_domains.join('\n'));
    point(s.hf_mirror_url ?? '');
    threshold(String(s.auto_approve_max_bytes / MB));
    limit(String(s.vault_quota_bytes / GB));
    flag(false);
  }
  function save() {
    tell('');
    const allowed_domains = [
      ...new Set(
        domains
          .split('\n')
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (allowed_domains.length > 128 || allowed_domains.some((d) => !domainPattern.test(d)))
      return action.setError('白名单每行须为纯域名，不含协议、端口或路径，最多 128 条。');
    const url = mirror.trim().toLowerCase();
    if (
      url &&
      (!/^https:\/\/[^/:?#@\\\s]+\/?$/i.test(url) ||
        !domainPattern.test(url.slice(8).replace(/\/$/, '')))
    )
      return action.setError('镜像仅允许纯 https:// 源地址，不含路径、查询串或凭据。');
    const vault_quota_bytes =
      quota === String(current.vault_quota_bytes / GB)
        ? current.vault_quota_bytes
        : Math.round(+quota * GB);
    const auto_approve_max_bytes = Math.round(+auto * MB);
    if (vault_quota_bytes < 100 * MB || !Number.isSafeInteger(vault_quota_bytes))
      return action.setError('总磁盘配额不得低于 100 MiB（约 0.1 GB）。');
    if (!auto.trim() || +auto < 0 || !Number.isSafeInteger(auto_approve_max_bytes))
      return action.setError('请填写有效的非负免审阈值。');
    void action.run(
      (signal) =>
        send<Settings>(
          policy,
          {
            expected_revision: current.revision,
            allowed_domains,
            hf_mirror_url: url || null,
            auto_approve_max_bytes,
            vault_quota_bytes,
          },
          'PATCH',
          signal,
        ),
      (s) => {
        load(s);
        tell('受控下载策略已保存');
        data.changed();
      },
      (e) => {
        if (e instanceof ApiError && e.code === 'revision_conflict') flag(true);
        if (e instanceof ApiError && e.status === 409 && e.code === 'quota_exceeded') data.reload();
      },
    );
  }
  return (
    <fieldset
      disabled={action.busy}
      className={dialogFields}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>受控下载策略与配额设置</strong>
        <StatusPill tone={data.offline ? 'danger' : 'success'}>
          {data.offline ? '离线模式（环境变量只读）' : '在线下载已启用（环境变量只读）'}
        </StatusPill>
      </div>
      <ErrorBox message={action.error} />
      {conflict && (
        <Button
          compact
          variant="secondary"
          onClick={() =>
            action.run(
              (signal) => api<Settings>(policy, { signal }),
              (s) => {
                load(s);
                data.reload();
              },
            )
          }
        >
          重新加载最新配置
        </Button>
      )}
      <div>
        <label>
          允许域名白名单（每行一个纯域名，最多 128 条）
          <textarea
            rows={4}
            className="font-mono"
            value={domains}
            onChange={(e) => allow(e.target.value)}
          />
        </label>
        <span className={hint}>
          示例：huggingface.co、modelscope.cn、arxiv.org（自动匹配子域，拒绝 IP 与内网地址）。
        </span>
      </div>
      <div>
        <label>
          HuggingFace 镜像源地址（可选，留空直连官方）
          <input
            className="font-mono"
            value={mirror}
            onChange={(e) => point(e.target.value)}
            placeholder="https://hf-mirror.com"
          />
        </label>
        <span className={hint}>仅接受纯 https:// 源地址，不含路径、查询串或账号密码。</span>
      </div>
      <div className={pair}>
        <div>
          <label>
            小文件白名单免审阈值（MB）
            <input type="number" min={0} value={auto} onChange={(e) => threshold(e.target.value)} />
          </label>
          <span className={hint}>填 0 时智能体申请均需人工审批。</span>
        </div>
        <div>
          <label>
            数据与模型总磁盘配额（GB）
            <input
              type="number"
              min={(100 * MB) / GB}
              step="any"
              value={quota}
              onChange={(e) => limit(e.target.value)}
            />
          </label>
          <span className={hint}>
            下限 100 MiB（约 0.1 GB），且不得低于当前已用 + 预占（{data.quota ? bytes(used) : '—'}）。
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={hint}>配置版本 {current.revision}</span>
        <Button
          variant="secondary" className="max-md:min-h-9"
          onClick={save}
          disabled={conflict}
          aria-describedby={conflict ? 'policy-conflict' : undefined}
        >
          保存策略
        </Button>
        {conflict && <span id="policy-conflict">请先重新加载最新配置。</span>}
      </div>
    </fieldset>
  );
}
