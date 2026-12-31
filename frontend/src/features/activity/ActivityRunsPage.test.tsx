import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApplicationActivity } from './ApplicationActivity';
import { ActivityRunsPage } from './ActivityRunsPage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const run = { id: 'root', parent_id: null, conversation_id: 'chat', task: '等待核对的任务', kind: 'agent', status: 'interrupted',
  created_at: '2026-10-24T00:00:00Z', href: '/runs/root', answer: '已经保存的结果一', result_version: 1,
  unread: true, attention: true, attention_reasons: ['unknown'], children: [], child_count: 0 };

it('distinguishes an empty run type filter from an empty view', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('/api/asset-deletions')) return Response.json([]);
    if (url.startsWith('/api/activity?')) return Response.json({
      revision: 1, counts: { all: 0, active: 0, attention: 0, unread: 0 },
      management: { attention: 0, items: [] }, conversations: {},
    });
    return Response.json({ items: [], next_cursor: null });
  });
  render(<MemoryRouter><ApplicationActivity conversationIds={[]} version={0}>
    <ActivityRunsPage />
  </ApplicationActivity></MemoryRouter>);
  expect(await screen.findByText('暂无运行记录')).toBeVisible();
  expect(screen.getByRole('button', { name: '全部 0' })).toHaveAttribute('aria-pressed', 'true');
  await userEvent.click(screen.getByRole('button', { name: '需确认 0' }));
  expect(await screen.findByText('暂无需人工确认的任务')).toBeVisible();
  await userEvent.click(screen.getByLabelText('运行类型'));
  await userEvent.click(await screen.findByRole('option', { name: '仅后台复盘任务' }));
  expect(await screen.findByText('暂无匹配记录')).toBeVisible();
  await userEvent.click(screen.getByLabelText('运行类型'));
  await userEvent.click(await screen.findByRole('option', { name: '全部运行类型' }));
  expect(await screen.findByText('暂无运行记录')).toBeVisible();
});

it('keeps review actions, pagination, cleanup and selection from attention',async()=>{
 const requests=vi.fn(async(url:string)=>{
 if(url.startsWith('/api/asset-deletions'))return Response.json([])
 if(url.startsWith('/api/activity?'))return Response.json({revision:1,counts:{all:2,active:0,attention:0,unread:1},management:{attention:0,items:[]},conversations:{}})
 if(url.includes('/activity/runs?view=all&run_type=evolution'))return Response.json({items:[{...run,kind:'evolution_review',task:'复盘内容',attention:false,child_count:2,children:[],answer:'~~~sql\nSELECT 1\n~~~'}],next_cursor:'more'})
 return Response.json({items:[],next_cursor:null})
 })
 vi.stubGlobal('fetch',requests)
 render(<MemoryRouter><ApplicationActivity conversationIds={[]} version={0}><ActivityRunsPage/></ApplicationActivity></MemoryRouter>)
 await userEvent.click(screen.getByLabelText('运行类型'))
 await userEvent.click(await screen.findByRole('option',{name:'仅后台复盘任务'}))
 expect(await screen.findByRole('link',{name:'查看详情'})).toHaveAttribute('href','/runs/root')
 expect(screen.getByText('复盘内容').closest('article')?.querySelector('p.line-clamp-2')).toBeNull()
 expect(screen.queryByRole('button',{name:'展开子任务列表'})).toBeNull()
 expect(screen.getByRole('link',{name:'复盘记录'})).toHaveAttribute('href','/memories?tab=review')
 expect(screen.queryByRole('button',{name:/^(进行中|需确认|全部) \d/})).toBeNull()
 expect(screen.getByRole('button',{name:'全部'})).toHaveAttribute('aria-pressed','true')
 expect(screen.getByText('复盘内容').closest('article')?.querySelectorAll('.button:not(.button-secondary,.button-quiet,.button-danger)')).toHaveLength(0)
 await userEvent.click(screen.getByRole('button',{name:'加载更多运行'}))
 expect(requests.mock.calls.some(([url])=>url.endsWith('cursor=more'))).toBe(true)
 await userEvent.click(screen.getByRole('button',{name:'清理旧记录'}))
 expect(await screen.findByRole('dialog')).toBeVisible()
})

it('acknowledges only the displayed version and leaves a newer result unread without recovering execution', async () => {
  let latest = run;
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      latest = { ...run, result_version: 2, answer: '请求途中到达的结果二' };
      return Response.json({ unread: true });
    }
    if (url.startsWith('/api/activity?')) return Response.json({ revision: latest.result_version, checked_at: '',
      counts: { all: 1, attention: 1, active: 0, unread: 1 }, conversations: {}, management: { attention: 0, items: [], truncated: false } });
    if (url.startsWith('/api/activity/runs')) return Response.json({ items: [latest], next_cursor: null });
    if (url.startsWith('/api/asset-deletions')) return Response.json([]);
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal('fetch', requests);
  render(<MemoryRouter><ApplicationActivity conversationIds={[]} version={0}><ActivityRunsPage /></ApplicationActivity></MemoryRouter>);
  await screen.findByText('已经保存的结果一');
  expect(requests.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
  await userEvent.click(screen.getByRole('button', { name: '标为已读' }));
  await screen.findByText('请求途中到达的结果二');
  const writes = requests.mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe('/api/activity/runs/root/read');
  expect(writes[0][1]?.body).toBe('{"version":1}');
  expect(screen.getByRole('button', { name: '标为已读' })).toBeInTheDocument();
  expect(screen.getByText('执行结果待核对')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '查看详情' })).toHaveAttribute('href', '/runs/root');
});

it('keeps three views reachable and paginates management notices beyond the compact global summary', async () => {
  const notice = { id: 'notice', kind: 'mcp', status: 'failed', attention: true, label: '最近操作', href: '/mcp?operation=notice' };
  const requests = vi.fn(async (url: string) => {
    if (url.startsWith('/api/activity?')) return Response.json({ revision: 1, checked_at: '', conversations: {},
      counts: { all: 1, attention: 0, active: 1, unread: 0 }, management: { attention: 2, items: [notice], truncated: true } });
    if (url.startsWith('/api/activity/management?kind=mcp')) return Response.json({ items: [url.includes('cursor=older')
      ? { ...notice, id: 'older', label: '更早的失败', href: '/mcp?operation=older' } : notice], next_cursor: url.includes('cursor=older') ? null : 'older' });
    if (url.startsWith('/api/activity/')) return Response.json({ items: [], next_cursor: null });
    return Response.json([]);
  });
  vi.stubGlobal('fetch', requests);
  render(<MemoryRouter><ApplicationActivity conversationIds={[]} version={0}><ActivityRunsPage /></ApplicationActivity></MemoryRouter>);
  await userEvent.click(await screen.findByRole('button', {name:'需确认 0'}));
  await userEvent.click(await screen.findByRole('button', { name: '查看全部后台操作' }));
  await userEvent.click(await screen.findByRole('button', { name: '加载更多工具服务操作' }));
  const old = await screen.findByText('更早的失败');
  expect(within(old.parentElement!).getByRole('link', { name: '前往处理 →' })).toHaveAttribute('href', '/mcp?operation=older');
  expect(screen.getByText('最近操作')).toBeInTheDocument();
  for (const label of ['进行中 1', '需确认 0', '全部 1']) await userEvent.click(screen.getByRole('button', { name: label }));
  await waitFor(() => expect(requests.mock.calls.some(([url]) => url === '/api/activity/runs?view=all')).toBe(true));
});
