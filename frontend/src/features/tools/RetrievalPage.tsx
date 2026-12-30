import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { WebSearchSettingsTab } from './retrieval/WebSearchSettingsTab';
import { AgentSettingsTabs } from './AgentSettingsTabs';
import { ChunksPreviewDialog } from './retrieval/ChunksPreviewDialog';
import { CollectionsAssetsTab } from './retrieval/CollectionsAssetsTab';
import { EngineConfigTab } from './retrieval/EngineConfigTab';
import { HitTestingTab } from './retrieval/HitTestingTab';
import { assetKey, basePath, modeLabel, type AssetRef, type Collection, type RetrievalStatus } from './retrieval/types';

export type { RetrievalStatus } from './retrieval/types';
const tabs = [['docs', '向量知识库与文档索引'], ['hittest', '召回测试（Hit Testing）'], ['engine', '引擎与档案配置'], ['web-search', '在线与深度搜索']] as const;
const statClass = 'min-w-0 rounded-xl border border-line bg-white p-3.5';

export function RetrievalPage() {
  const [params, setParams] = useSearchParams();
  const web = params.get('tab') === 'web-search';
  const guide = useFeatureGuide('在线与深度搜索使用说明', {
    purpose: '在线搜索与深度搜索怎么配合工作？',
    steps: [
      <><strong>常规轻搜索 vs 深度搜索</strong>：普通聊天默认走快速轻搜索（5–15 秒），绝不擅自启动深搜；需要多维度交叉查证时，在聊天输入框「+」菜单点亮「深度搜索」（单轮生效），助手会先查内部资料缺口、输出检索计划待你确认后再并发精读；研发工作台在开启下方自主调用开关后可按需进入深度搜索。</>,
      <><strong>开箱零付费运行</strong>：默认只启用免费公开源（内置免费聚合 + arXiv / OpenAlex / GitHub）；扩展搜索引擎（SearXNG / Tavily / Brave）仅在部署环境 <code>.env</code> 配置对应地址或密钥后才可开启，密钥绝不落库或明文显示。</>,
      <><strong>零污染材料库与按需保留</strong>：在线搜索抓取的网页默认保存为「临时网页快照」（默认 24 小时后自动清理正文并保留原外链），不会自动污染材料库；高价值一手资料可在回答底部或预览抽屉一键保留到材料库（入库自动完成 1 次向量索引，研发交付正文引用的网页会自动固化）。</>,
    ],
  });
  const tab = web ? 'web-search' : params.get('tab') === 'hittest' ? 'hittest' : params.get('tab') === 'engine' ? 'engine' : 'docs';
  const [kind, identity] = (params.get('asset') ?? '').split(':');
  const asset: AssetRef | null = (kind === 'knowledge' || kind === 'source') && identity ? { asset_kind: kind, asset_id: identity } : null;
  const [revision, setRevision] = useState(0);
  const status = useResource<RetrievalStatus>(basePath + '/status', revision);
  const groups = useResource<Collection[]>(basePath + '/collections', revision);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const data = status.data;
  const queue = data?.index_queue;
  const active = data?.profiles.find((profile) => profile.active);
  const canEmbed = Boolean(data?.embedding_provider.configured && !data.embedding_provider.gated_by_model_calls);
  const refresh = useCallback((message?: string) => {
    if (message) setNotice(message);
    setRevision((value) => value + 1);
  }, []);
  const hasWork = Boolean(queue?.pending || queue?.indexing);
  useEffect(() => {
    if (!hasWork) return;
    const interval = window.setInterval(refresh, 4000);
    return () => window.clearInterval(interval);
  }, [hasWork, refresh]);

  function openAsset(target: AssetRef | null) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (target) next.set('asset', assetKey(target));
      else next.delete('asset');
      return next;
    });
  }

  async function retryFailed() {
    setBusy(true);
    setError('');
    try {
      const result = await send<{ retried: number }>(basePath + '/jobs/retry-failed');
      refresh(`已重新提交 ${result.retried} 个作业。`);
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  return <>
    <PageTitle title="智能体设置">
      <Button className="button-secondary" onClick={() => refresh()}><RefreshCw size={15} />刷新状态</Button>
    </PageTitle>
    <AgentSettingsTabs />
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div className="inline-flex max-w-full flex-wrap rounded-xl border border-line bg-white p-1 text-xs font-medium" role="tablist" aria-label="检索与向量">
        {tabs.map(([value, label]) => <button key={value} id={`rag-tab-${value}`} role="tab"
          aria-controls={`rag-panel-${value}`} aria-selected={tab === value}
          className={`rounded-lg px-3 py-1.5 ${tab === value ? 'bg-brand text-white' : 'text-control hover:bg-canvas'}`}
          onClick={() => setParams(value === 'docs' ? {} : { tab: value })}>{label}</button>)}
      </div>
      {web ? guide.trigger : notice && <p role="status" className="m-0 rounded-lg bg-[#eef5f2] px-3 py-1.5 text-xs text-brand">{notice}</p>}
    </div>
    {web ? guide.panel : <>
    <ErrorBox message={status.error || groups.error || error} />
    {status.loading && !data && <Loading />}
    {data && <section aria-label="向量索引概览" className="mb-4 grid gap-3 md:grid-cols-2 lg:grid-cols-4">
      <div className={statClass}>
        <div className="text-xs text-muted">当前生效模式</div>
        <div className="mt-1.5 break-words text-sm font-semibold">{modeLabel[data.effective_mode]}</div>
        <div className="mt-0.5 text-[11px] text-muted">pgvector {data.pgvector.installed ? `v${data.pgvector.version}` : '未安装'} · 自动入队{data.settings.auto_index_enabled ? '开启' : '关闭'}</div>
      </div>
      <div className="min-w-0 rounded-xl border-2 border-[#cde0d8] bg-[#eef5f2]/40 p-3.5">
        <div className="flex flex-wrap justify-between gap-1 text-xs font-medium text-brand"><span>活跃档案覆盖率</span>
          <strong className="font-semibold">{Math.round(data.coverage.ratio * 100)}%</strong></div>
        <div className="mt-1 text-[15px] font-semibold">{data.coverage.embedded_chunks} / {data.coverage.total_chunks} 分块</div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${data.coverage.ratio * 100}%` }} />
        </div>
        <div className="mt-1.5 text-[11px] text-control">口径：已发布知识 + 已入库材料（不含临时快照）</div>
      </div>
      <div className={statClass}>
        <div className="text-xs text-muted">活跃嵌入档案</div>
        <div className="mt-1.5 truncate text-sm font-semibold" title={active?.profile_id}>{active?.model ?? '暂无活跃档案'}</div>
        {active && <div className="mt-0.5 text-[11px] text-muted">{active.dimensions} 维 · {active.provider} · {active.contextual ? '上下文增强' : '原文嵌入'}</div>}
      </div>
      <div className={statClass}>
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted">
          <span>异步向量化队列</span>
          {((queue?.failed ?? 0) + (queue?.ephemeral_failed ?? 0)) > 0 && (
            <Button type="button" variant="danger" compact
              aria-describedby={busy || !canEmbed?'failed-index-reason':undefined} disabled={busy || !canEmbed} onClick={() => void retryFailed()}>
              重试失败 ({(queue?.failed ?? 0) + (queue?.ephemeral_failed ?? 0)})
            </Button>
          )}
        </div>
        {(busy || !canEmbed) && <small className="text-muted" id="failed-index-reason">{busy?'正在处理当前操作。':'需要先配置并启用可用的嵌入服务。'}</small>}
        <div className="mt-1.5 text-xs font-semibold">{queue?.pending ?? 0} 待索引 · {queue?.indexing ?? 0} 索引中 · {queue?.failed ?? 0} 失败</div>
        <div className="mt-0.5 text-[11px] text-muted">
          {queue?.ephemeral_failed
            ? `另含 ${queue.ephemeral_failed} 项未入库会话临时材料失败`
            : 'Celery 事务外盒 · 重启等待手动重试'}
        </div>
      </div>
    </section>}
    </>}
    <div role="tabpanel" id={`rag-panel-${tab}`} aria-labelledby={`rag-tab-${tab}`} className="min-w-0">
      {web && <WebSearchSettingsTab />}
      {tab === 'docs' && <CollectionsAssetsTab groups={groups.data ?? []} revision={revision}
        canEmbed={canEmbed} onChange={refresh} onPreview={openAsset} />}
      {tab === 'hittest' && <HitTestingTab groups={groups.data ?? []} settings={data?.settings} onPreview={openAsset} />}
      {tab === 'engine' && <EngineConfigTab data={data} refresh={refresh} />}
    </div>
    {!web && asset && <ChunksPreviewDialog key={assetKey(asset)} asset={asset} revision={revision} canEmbed={canEmbed}
      onClose={() => openAsset(null)} onChange={refresh} />}
  </>;
}
