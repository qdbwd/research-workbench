import { Select } from '../../shared/ui/Select';
import { useState } from 'react';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog, DialogSteps } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { capabilityName, capabilitySummary, type CapabilityChoice } from './capabilities';
import { CapabilityDetails } from './CapabilityDetails';

type EffectiveTool = CapabilityChoice & {
  available: boolean;
  unavailable_explanations?: string[];
  requires_approval?: boolean;
};
type Preview = {
  policy_revision: number;
  tools: EffectiveTool[];
  skills: { available: boolean; explanation: string };
};

/** 可用性仍由服务器计算；按需查看保存结果，不在主页面重复铺开完整目录。 */
export function EffectiveCapabilities({
  roleId,
  version = 0,
  initialOpen = false,
  compact = false,
}: {
  roleId?: string;
  version?: number;
  initialOpen?: boolean;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [knowledge, setKnowledge] = useState(false);
  const [delegation, setDelegation] = useState(true);
  const [detail, setDetail] = useState<CapabilityChoice | null>(null);
  const params = new URLSearchParams({
    knowledge_only: String(knowledge),
    delegation: String(delegation),
  });
  if (roleId) params.set('role_id', roleId);
  const result = useResource<Preview>(open ? `/api/tools/effective?${params}` : null, version);
  const term = query.trim().toLowerCase();
  const rows =
    result.data?.tools.filter(
      (item) =>
        [item.id, item.name, capabilityName(item), capabilitySummary(item), item.description]
          .some(value => value?.toLowerCase().includes(term)) &&
        (filter === 'all' || item.available === (filter === 'available')),
    ) ?? [];
  return (
    <>
      <Button type="button" variant="secondary" compact={compact} onClick={() => setOpen(true)}>
        查看有效工具
      </Button>
      {open && (
        <Dialog
          title={roleId ? '角色的有效工具' : '主智能体的有效工具'}
          onClose={() => setOpen(false)}
        >
          <DialogSteps>
          <p className="mt-0 text-sm text-muted">
            按已保存配置与下列任务选项计算；未保存的编辑不影响这里。实际任务仍会校验最新许可和操作条件。
          </p>
          <div className="mb-4 flex flex-wrap gap-4">
            <label className="m-0 flex-row items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={knowledge}
                onChange={(e) => setKnowledge(e.target.checked)}
              />
              仅知识库
            </label>
            {!roleId && (
              <label className="m-0 flex-row items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={delegation}
                  onChange={(e) => setDelegation(e.target.checked)}
                />
                允许子智能体分工
              </label>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              className="min-w-[180px] flex-1 rounded-xl border-line px-3.5 py-2 text-[13px]"
              type="search"
              aria-label="搜索有效工具"
              placeholder="搜索工具名称…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <Select
              className="w-40"
              aria-label="可用状态"
              value={filter}
              onValueChange={(nextValue) => setFilter(nextValue)}
            >
              <Select.Option value="all">全部状态</Select.Option>
              <Select.Option value="available">可用</Select.Option>
              <Select.Option value="unavailable">不可用</Select.Option>
            </Select>
          </div>
          {result.loading && <Loading />}
          <ErrorBox message={result.error} />
          {result.data && !result.loading && !result.error && (
            <>
              <p className="text-xs text-muted">
                当前配置修订 {result.data.policy_revision} · 可用{' '}
                {result.data.tools.filter((item) => item.available).length} 项
              </p>
              <p className="text-xs text-muted">
                Skills 按需读取：{result.data.skills.available ? '可用' : '不可用'}。
                {result.data.skills.explanation}
              </p>
              <ul className="grid list-none gap-3 p-0 md:grid-cols-2 lg:grid-cols-3">
                {rows.map((item) => (
                  <li key={item.id} className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-line bg-white p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <strong className="text-[13px] [overflow-wrap:anywhere]">{capabilityName(item)}</strong>
                        {capabilityName(item) !== item.name && <code className="block text-[11px] text-muted [overflow-wrap:anywhere]">{item.name}</code>}
                      </div>
                      <StatusPill tone={item.available ? 'success' : 'neutral'}>
                        {item.available ? '可用' : '不可用'}
                      </StatusPill>
                    </div>
                    <p className="line-clamp-2 text-xs text-muted">
                      {capabilitySummary(item)}
                    </p>
                    {item.unavailable_explanations?.map((reason) => (
                      <p className="text-xs text-[#965b26]" key={reason}>
                        {reason}
                      </p>
                    ))}
                    {item.requires_approval && <p className="text-xs">每次调用需确认</p>}
                    <Button variant="secondary" compact
                      type="button"
                      className="self-start"
                      onClick={() => setDetail(item)}
                    >
                      查看{capabilityName(item)}详情
                    </Button>
                  </li>
                ))}
              </ul>
              {!rows.length && <p>没有匹配的工具。</p>}
            </>
          )}
          {detail && <CapabilityDetails choice={detail} onClose={() => setDetail(null)} />}
          </DialogSteps>
        </Dialog>
      )}
    </>
  );
}
