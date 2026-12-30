import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CategoryManager } from './memory/MemoryCategories';
import { CuratorPanel } from './evolution/CuratorPanel';
import { DownloadQueue } from './sources/DownloadQueue';
import type { ComponentProps } from 'react';

afterEach(() => {cleanup(); vi.unstubAllGlobals();});
it('取消删除类别留在同一弹窗且不改任何记忆', async () => {
  const user = userEvent.setup();
  render(<CategoryManager categories={[{id:'c',name:'示例',revision:2,memory_count:3}]} onChanged={vi.fn()} onClose={vi.fn()} />);
  await user.click(screen.getByRole('button',{name:'删除类别'}));
  expect(document.querySelectorAll('dialog')).toHaveLength(1);
  expect(screen.getByText(/3 条记忆将移到/)).toBeVisible();
  await user.click(screen.getByRole('button',{name:'保留类别'}));
  expect(screen.queryByRole('button',{name:'删除类别并保留记忆'})).not.toBeInTheDocument();
});
it('无终态下载时说明直接关联禁用清空按钮', () => {
  const idle = {jobs:[],list:{data:{items:[],counts:{}}}} as unknown as ComponentProps<typeof DownloadQueue>['data'];
  render(<MemoryRouter><DownloadQueue data={idle} download={vi.fn()} jump={vi.fn()} sources={[]} tell={vi.fn()}/></MemoryRouter>);
  const action = screen.getByRole('button',{name:'清空已结束记录'});
  expect(action).toBeDisabled();
  expect(action).toHaveAccessibleDescription(/没有|暂无/);
  const header = screen.getByRole('region', {name:'下载队列操作'});
  expect(header.children).toHaveLength(2);
  const [description, actions] = Array.from(header.children);
  expect(description).toContainElement(screen.getByText(/删除历史记录不会影响/));
  expect(description).toContainElement(screen.getByText(/暂无已结束记录可清空/));
  expect(actions).toContainElement(action);
  expect(actions).toContainElement(screen.getByRole('link',{name:/白名单与配额策略/}));
});
it('刷新恢复进行中整理、精确取消且两阶段清理均限定整理历史',async()=>{
  const user = userEvent.setup();
  const bodies:Record<string,unknown>[]=[];
  const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(input);
    if(url.endsWith('/changes/cleanup')){bodies.push(JSON.parse(String(init?.body)));return Response.json({matched:1,deleted:0});}
    if(url.includes('/jobs?'))return Response.json([{id:'j',run_id:'run-1',status:'running'}]);
    return Response.json(url.includes('/preview')?{items:[],due:false}:{});
  });
  vi.stubGlobal('fetch',fetcher);
  const records={items:[],loading:false} as unknown as ComponentProps<typeof CuratorPanel>['records'];
  render(<MemoryRouter><CuratorPanel version="a" refresh={vi.fn()} records={records}/></MemoryRouter>);
  expect(await screen.findByRole('button',{name:'取消整理'})).toBeVisible();
  expect(fetcher.mock.calls.map(([u])=>String(u))).toContain('/api/evolution/jobs?job_type=curator&limit=5');
  await user.click(screen.getByRole('button',{name:'取消整理'}));
  await waitFor(()=>expect(fetcher.mock.calls.some(([u,o])=>String(u)==='/api/runs/run-1/cancel'&&o?.method==='POST')).toBe(true));
  await user.click(screen.getByRole('button',{name:/清理已驳回/}));
  await screen.findByText(/本次预计清理/);
  await user.click(screen.getByRole('button',{name:'确认清理'}));
  await waitFor(()=>expect(bodies).toEqual([{scope:'non_applied',job_type:'curator',dry_run:true},{scope:'non_applied',job_type:'curator',dry_run:false}]));
});
