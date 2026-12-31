import { useRef, useState } from 'react';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox, Loading, Markdown } from '../../shared/ui/components';
import { StatusPill } from '../../shared/ui/StatusPill';
import { capabilityName, capabilitySummary, capabilityType, type CapabilityChoice } from './capabilities';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schemaTypes(property: unknown): string[] {
  if (!isRecord(property)) return [];
  for (const choices of [property.anyOf, property.oneOf]) {
    if (!Array.isArray(choices)) continue;
    const types = choices.flatMap(schemaTypes);
    if (types.length) return types;
  }
  if (Object.hasOwn(property, 'const')) return ['const(' + JSON.stringify(property.const) + ')'];
  if (Array.isArray(property.enum)) return ['enum(' + property.enum.map(value => JSON.stringify(value)).join(', ') + ')'];
  if (typeof property.$ref === 'string') return ['$ref: ' + property.$ref];
  const formatType = (type: string) => {
    if (type !== 'array') return type;
    const items = [...new Set(schemaTypes(property.items))];
    return items.length ? 'array<' + items.join(' | ') + '>' : type;
  };
  if (typeof property.type === 'string') return [formatType(property.type)];
  if (Array.isArray(property.type) && property.type.every(type => typeof type === 'string')) {
    return property.type.map(formatType);
  }
  return [];
}

function formatSchemaType(property: unknown): string {
  return [...new Set(schemaTypes(property))].join(' | ') || '—';
}

function ParameterSchema({ schema }: { schema: unknown }) {
  const [raw, setRaw] = useState(false);
  const record = isRecord(schema) ? schema : null;
  const properties = isRecord(record?.properties) ? Object.entries(record.properties) : [];
  const required = Array.isArray(record?.required) ? record.required : [];
  const canShowTable = record !== null && (isRecord(record.properties) ||
    ((record.type === undefined || record.type === 'object') &&
      Object.keys(record).every(key => key === 'type' || key === 'title')));
  const showRaw = raw || !canShowTable;
  return <section className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="m-0 text-[13px] font-semibold">调用参数{canShowTable && '（' + properties.length + ' 项）'}</h3>
      {canShowTable && <Button type="button" compact variant="secondary" onClick={() => setRaw(value => !value)}>
        {raw ? '返回参数表格' : '查看原始 Schema'}
      </Button>}
    </div>
    {!canShowTable && <p className="m-0 text-xs text-muted">{record
      ? '此定义没有可展开的属性列表，可查阅原始 Schema。'
      : '参数定义不是对象，以下为原始值。'}</p>}
    {showRaw ? <pre className="m-0 max-h-56 overflow-auto rounded-xl border border-line bg-canvas p-3.5 text-xs">
      {JSON.stringify(schema, null, 2) ?? '未提供 Schema'}
    </pre> : properties.length ? <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-[12.5px]">
        <thead className="border-b border-line bg-canvas text-left text-muted">
          <tr>{['参数名', '类型', '约束', '说明'].map(heading => <th key={heading} scope="col" className="px-3.5 py-2 font-semibold">{heading}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-line">
          {properties.map(([name, property]) => {
            const description = isRecord(property) && typeof property.description === 'string' ? property.description : '—';
            const mandatory = required.includes(name);
            return <tr key={name}>
              <th scope="row" className="px-3.5 py-2.5 text-left font-mono font-medium text-brand">{name}</th>
              <td className="px-3.5 py-2.5 font-mono text-control [overflow-wrap:anywhere]">{formatSchemaType(property)}</td>
              <td className="px-3.5 py-2.5"><StatusPill tone={mandatory ? 'danger' : 'neutral'}>{mandatory ? '必填' : '可选'}</StatusPill></td>
              <td className="min-w-24 whitespace-pre-wrap px-3.5 py-2.5 text-control [overflow-wrap:anywhere]">{description}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div> : <p className="m-0 rounded-xl border border-line bg-canvas p-3.5 text-xs text-muted">此工具无需传入参数。</p>}
  </section>;
}

type Detail = {
  definition?: { name: string; description: string; parameters?: unknown };
  content?: string;
  body?: string;
  version?: string;
  compatibility?: string;
  resources?: { path: string; size: number; binary: boolean }[];
};

/** 只读取选中的定义或技能资源，不把管理页阅读变成执行或授权。 */
export function CapabilityDetails({
  choice,
  onClose,
  onEdit,
}: {
  choice: CapabilityChoice;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const [retry, setRetry] = useState(0);
  const [resource, setResource] = useState<string | null>(null);
  const resourceOpener = useRef<HTMLButtonElement>(null);
  function closeResource() {
    setResource(null);
    queueMicrotask(() => resourceOpener.current?.focus());
  }
  function closeDetail() {
    if (resource) closeResource(); else onClose();
  }
  const url =
    choice.detail_url ??
    (/^(builtin|middleware|mcp):/.test(choice.id)
      ? `/api/tools/detail?tool_id=${encodeURIComponent(choice.id)}`
      : null);
  const detail = useResource<Detail>(url, retry);
  const source = useResource<{ content: string | null; binary: boolean }>(
    resource && choice.detail_url
      ? `${choice.detail_url}/resource?path=${encodeURIComponent(resource)}`
      : null,
  );
  const title = capabilityName(choice);
  const type = capabilityType(choice);
  const definition = detail.data?.definition;
  const purpose = definition?.description || capabilitySummary(choice);
  return (
    <Dialog title={title} size="narrow" onClose={closeDetail}
      headerActions={<>
        {choice.name !== title && <code className="max-w-full break-all rounded-md border border-line bg-canvas px-2 py-0.5 text-[11.5px] text-brand">{choice.name}</code>}
        {type && <StatusPill tone="success">{type}</StatusPill>}
      </>}
      footer={<><Button type="button" variant="secondary" compact onClick={closeDetail}>关闭</Button>
        {onEdit && !resource && <Button type="button" variant="secondary" compact onClick={onEdit}>编辑正文</Button>}</>}>
      <div className="space-y-4">
        {purpose && <section className="rounded-xl border border-line bg-canvas px-4 py-3">
          <h3 className="m-0 mb-1 text-[11.5px] font-semibold text-muted">完整用途</h3>
          <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere]">{purpose}</p>
        </section>}
        {choice.unavailable_reason && (
          <p className="rounded-lg bg-[#fbf4e9] p-3 text-sm">{choice.unavailable_reason}</p>
        )}
        {detail.loading && <Loading />}
        <ErrorBox message={detail.error} />
        {detail.error && <Button type="button" variant="secondary" onClick={() => setRetry(retry + 1)}>
          重新加载详情
        </Button>}
        {definition && <ParameterSchema schema={definition.parameters} />}
        {detail.data?.content !== undefined && (
          <>
            <p className="text-xs text-muted">版本：{detail.data.version}</p>
            <h3>使用条件</h3>
            <p className="text-sm">
              {detail.data.compatibility ||
                '详细要求见技能正文。启用技能不会安装依赖或授予工具权限。'}
            </p>
            <h3>技能正文</h3>
            <Markdown text={detail.data.body ?? detail.data.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')} />
            <h3>配套资源</h3>
            <ul className="list-none space-y-2 p-0">
              {detail.data.resources?.map((item) => (
                <li
                  key={item.path}
                  className="flex items-center justify-between gap-3 rounded-lg border border-line p-3"
                >
                  <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
                    {item.path}
                    <small className="ml-2 text-muted">{item.size.toLocaleString()} 字节</small>
                  </span>
                  <Button
                    type="button" compact variant="secondary" className="shrink-0"
                    onClick={event => { resourceOpener.current=event.currentTarget; setResource(item.path); }}
                  >
                    {item.binary ? '资源信息' : '查看内容'}
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
        {choice.members && (
          <>
            <h3>包含的工具（{choice.members.length}）</h3>
            <ul className="list-none space-y-2 p-0">
              {choice.members.map((item) => (
                <li key={item.id} className="rounded-lg border border-line p-3 text-sm">
                  <strong>{capabilityName(item)}</strong>
                  <p className="mb-0 text-xs text-muted">{capabilitySummary(item)}</p>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {resource && (
        <section aria-label={resource} className="mt-3 rounded-lg border border-line p-3">
          <Button variant="secondary" compact type="button" onClick={closeResource}>← 返回详情</Button><h3>{resource}</h3>
          {source.loading && <Loading />}
          <ErrorBox message={source.error} />
          {source.data?.binary ? (
            <p>二进制配套资源，管理页面不执行或渲染此文件。</p>
          ) : (
            source.data && (
              <pre className="overflow-auto whitespace-pre-wrap rounded-lg bg-canvas p-4 text-xs [overflow-wrap:anywhere]">
                {source.data.content}
              </pre>
            )
          )}
        </section>
      )}
    </Dialog>
  );
}
