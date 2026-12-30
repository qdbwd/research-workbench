import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ResearchPage } from './ResearchPage';
import { designKeys, deriveGrantBudgets, publishExperiment } from './experimentApi';
import { renderDomainPreview } from '../chat/preview/DomainPreview';
import { useResearchChat } from './chatPlugin';
import { ComposerSession } from '../chat/drafts/session';
import { EmbeddedResearchExperiments, ResearchExperimentsPage } from './ResearchExperimentsPage';
import { ResearchMapPage } from './ResearchMapPage';
import { formatMetric } from './ExperimentRuns';

afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()});
const node={id:'n',question:'验证对照组',status:'open',required:true,evidence:[],related:[],evidence_ids:[],
  experiment_summary:{series_count:1,total_runs:4,active_runs:1,best_metric:'score',best_value:0.8,best_delta:null,best_verdict:'keep'}};
const task={id:'t',title:'性能测试',status:'open',control_version:1,home_conversation_id:'chat',main_branch_id:'b',write_branch_id:'b',
  head:{id:'h',number:1,branch_id:'b',state:{phase:'validation',brief:{goal:'测试'}}},
  workbench:{counts:{experiments_total:4,experiments_pending:1},git:{branch_name:'main'},available_skills:[],stage_prompts:{}}};
const sample={id:'s',title:'初始系列',goal:'验证',branch_id:'b',target_node_id:'n',status:'draft',runner_kind:'python-sandbox-v1',
  timeout_seconds:30,metric_spec:{primary_metric:'score',direction:'maximize',constraints:[],seed:0},
  verifier_script:'print(1)',verifier_sha256:'abc',design_plan:Object.fromEntries(designKeys.map(k=>[k,'在固定样本上只改变一个核心因素'+k])),
  input_manifest:['shared','verifier_only'].map((visibility,i)=>({name:'data'+i,visibility,kind:'inline_json',bytes:10,sha256:'abc'})),
  auto_loop_config:{},run_counts:{},leaderboard:[]};
const run={id:'a',series_id:'s',branch_id:'b',iteration_no:1,artifacts:[],created_at:'2026-12-15',status:'awaiting_approval',
  hypothesis_delta:'更改窗口',experiment_script:'run()',diff_against_id:null};
function fixture(overrides:object={},reject=false,options:{readTask?:()=>typeof task & {viewed_branch_archived?:boolean}; enabled?:boolean;
  legacy?:{id:string;legacy:true;status:string;question:string;image:string;script_sha256:string}[]; compare?: (url:string)=>Promise<Response>;
  mapNodes?: (typeof node & {linked_experiments?: {id:string;status:string;question:string}[]})[];
  readSeries?: (url:string)=>Promise<Response>|Response}={}){
  const s={...sample,leaderboard:[] as (typeof run)[],...overrides};
  const writes:{url:string;body:Record<string,unknown>;method:string}[]=[];
  const urls:string[]=[];
  const fetcher=vi.fn(async (url:string,init?:RequestInit)=>{
    urls.push(url);
    if(init?.method){
      writes.push({url,body:JSON.parse(String(init.body)),method:init.method});
      if(reject) return Response.json({detail:'裁判脚本语法错误'},{status:400});
      if(url.endsWith('/map')) return Response.json({detail:'节点存在在途实验',code:'experiment_premise_locked'},{status:409});
      if(url.endsWith('/auto-loop')) s.auto_loop_config={...s.auto_loop_config,enabled:false,stop_reason:'已中止'};
      return Response.json(init.method==='DELETE'?{deleted:true,series_id:'s'}:s);
    }
    if(url.includes('/branches')) return Response.json({items:[]});
    if(url.includes('/map')) return Response.json({revision_id:'h',branch_id:'b',number:1,nodes:options.mapNodes??[node]});
    if(url.includes('/experiment-series/s')) return Response.json(s);
    if(url.includes('/experiment-series'))return options.readSeries?.(url)??Response.json([s]);
    const items=[...s.leaderboard,...(options.legacy??[])];
    if(url.includes('/experiments/')){
      if(url.includes('?diff_against=') && options.compare) return options.compare(url);
      const id=url.split('/experiments/')[1].split('?')[0];
      return Response.json({...run,...items.find(r=>r.id===id),id});
    }
    if(url.includes('/experiments'))return Response.json({enabled:options.enabled??true,items});
    return Response.json(options.readTask?.()??task);
  });
  vi.stubGlobal('fetch',fetcher);
  return {writes,urls};
}
function page(tab='experiments'){
  return render(<MemoryRouter initialEntries={['/research/t?tab='+tab]}><Routes>
    <Route path="/research/:taskId" element={<ResearchPage/>}/><Route path="/chat/chat" element={<Anchor/>}/>
  </Routes></MemoryRouter>)
}
function Anchor(){
  const session=new ComposerSession('chat');
  const location=useLocation();
  const chat=useResearchChat({conversationId:'chat',composerSession:session,composerState:session.snapshot(),archived:false,checkingArchive:false,domainRevision:'1'});
  return <div>{chat.composerContextSlot}<output>{location.search}</output><pre>{chat.submission.context}</pre></div>
}
const click=async(name:string|RegExp,role='button')=>fireEvent.click(await screen.findByRole(role,{name}));
const change=(name:string|RegExp,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
it('F01 五项框架和双可见性，早期空框架只改标题',async()=>{
  fixture();
  page();
  for(const key of designKeys)expect(await screen.findByText(sample.design_plan[key])).toBeVisible();
  await click(/只读输入清单/,'tab');
  expect(screen.getByText('公开输入')).toBeVisible();
  expect(screen.getByText('仅裁判可见')).toBeVisible();
  cleanup();
  // 模拟 JSONB 返回不同字段顺序，不能把未修改的指标护栏一并回写。
  const {writes}=fixture({design_plan:null,input_manifest:[],metric_spec:{
    seed:0,direction:'maximize',constraints:[{op:'<=',value:2,metric:'time'}],primary_metric:'score',
  }});
  page();
  expect(await screen.findByText(/早期存量/)).toBeVisible();
  await click('修订草稿');
  change('系列标题','新标题');
  await click('保存草稿修订');
  expect(writes[0]).toMatchObject({method:'PATCH'});
  expect(writes[0].body).toEqual({title:'新标题',operation_id:expect.any(String),expected_control_version:1});
});
it('F02 空约束、种子边界、前导缩进、可见性增量及预检失败保留输入与重试键',async()=>{
  const {writes}=fixture({},true);
  page();
  await click('修订草稿');
  await click(/添加硬约束/);
  change('约束指标 1','time');
  expect(screen.getByLabelText('约束值 1')).toHaveValue(null);
  await click('保存草稿修订');
  expect(screen.getByText(/合法数值/)).toBeVisible();
  change('约束值 1','0');
  change('随机种子','4294967296');
  await click('保存草稿修订');
  expect(screen.getByText(/随机种子须为/)).toBeVisible();
  expect(writes).toHaveLength(0);
  change('随机种子','4294967295');
  change(/评测裁判源码/,'  print(');
  await click('data0 可见性','combobox');
  await click('仅裁判可见','option');
  await click('保存草稿修订');
  expect(await screen.findByText(/裁判脚本语法错误/)).toBeVisible();
  expect(screen.getByLabelText(/评测裁判源码/)).toHaveValue('  print(');
  expect(writes[0].body).toMatchObject({verifier_script:'  print(',input_visibilities:{data0:'verifier_only'}});
  await click('保存草稿修订');
  expect(writes[1].body).toEqual(writes[0].body);
});
it('F03 空稿删除有请求体，远端删除同时清选中和预览',async()=>{
  const {writes}=fixture();
  page();
  await click('删除空草稿');
  await click('确认删除空草稿');
  expect(writes[0]).toMatchObject({method:'DELETE',body:{operation_id:expect.any(String),expected_control_version:1}});
  await screen.findByText(/暂无实验系列/);
  cleanup();
  const {urls}=fixture();
  page();
  await click(/评测裁判源码/,'tab');
  await click('在右侧分栏展开');
  expect(screen.getByRole('region',{name:'资料查看器'})).toBeVisible();
  urls.length=0;
  act(()=>publishExperiment({task_id:'t',branch_id:'b',series_id:'s',status:'deleted'}));
  await screen.findByText(/暂无实验系列/);
  expect(screen.queryByRole('region',{name:'资料查看器'})).toBeNull();
  expect(urls.some(u=>u.includes('/experiment-series/s'))).toBe(false);
});
it('F04 锁定与审批只提交允许的字段，在途禁止归档',async()=>{
  const {writes}=fixture({status:'locked',run_counts:{awaiting_approval:1},leaderboard:[run]});
  page();
  await click(/审阅并决策/);
  expect(screen.queryByText('删除空草稿')).toBeNull();
  expect(screen.queryByText('修订草稿')).toBeNull();
  expect(screen.getByRole('button',{name:'归档系列'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'归档系列'})).toHaveAttribute('title',expect.stringContaining('在途'));
  change(/仅驳回提案时记录/,'不应发送');
  await click('批准运行');
  expect(writes[0].body.action).toBe('approve');
  expect(writes[0].body).not.toHaveProperty('reason');
});

it('F05 账本降级、三条用量、中止再开与零重试',async()=>{
  const {writes}=fixture({status:'locked',auto_loop_config:{enabled:true,grant_budgets:deriveGrantBudgets(6),max_valid_runs:3,max_total_executions:6,early_stop_no_improve:2},
    auto_loop_usage:{model_requests:null,tool_calls:1,active_seconds:20}});
  page();
  expect(await screen.findByText('账本暂不可读')).toBeVisible();
  expect(screen.getByRole('button',{name:'归档系列'})).toBeDisabled();
  expect(screen.getAllByRole('progressbar')).toHaveLength(3);
  await click('中止自动迭代');
  await click('确认中止');
  await click('重新开启');
  change(/总执行硬上限/,'2');
  change(/单步报错自动修错/,'0');
  expect(screen.getByText('模型请求 ≤ 12 次')).toBeVisible();
  expect(screen.getByText('工具调用 ≤ 24 次')).toBeVisible();
  await click('签发独立预算袋并启动');
  expect(writes[1].body).toMatchObject({action:'start',max_total_executions:2,max_crash_retries_per_step:0});
  expect(writes[1].body).not.toHaveProperty('expected_control_version');
});
it('F06 地图徽章、锁提示和对话实验锚点可以清除',async()=>{
  fixture({status:'locked',run_counts:{running:1}});
  page('map');
  expect(await screen.findByRole('link',{name:/运行中 1.*最佳/})).toHaveAttribute('href',expect.stringContaining('node=n'));
  await click('编辑主题');
  change('具体问题','换掉实验目标');
  await click('保存修改');
  expect(await screen.findByRole('link',{name:/查看锁定前提/})).toHaveAttribute('href',expect.stringContaining('series=s'));
  await click('取消');
  await click('在对话中发起实验');
  expect(await screen.findByText(/请补齐五项/)).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('followup_node=n&followup_intent=experiment');
  await click('移除地图追问锚点');
  expect(screen.getByRole('status')).toHaveTextContent(/^$/);
});
it('F07 待处理优先，清零显示总数且无旧授权请求',async()=>{
  const {urls}=fixture();
  page();
  expect(await screen.findByRole('tab',{name:/独立实验.*1 待处理/})).toBeVisible();
  task.workbench.counts.experiments_pending=0;
  act(()=>publishExperiment({task_id:'t',branch_id:'b',series_id:'s',status:'completed'}));
  expect(await screen.findByRole('tab',{name:/独立实验.*4/})).toBeVisible();
  expect(urls.some(u=>u.includes('/autonomy'))).toBe(false);
  task.workbench.counts.experiments_pending=1;
});
it('F08 切运行重置比较，切分支清空弹窗和预览',async()=>{
  const {urls}=fixture({status:'locked',leaderboard:[run,{...run,id:'b',iteration_no:2}]});
  const mount=(branch:string)=><MemoryRouter><EmbeddedResearchExperiments branchId={branch} taskId="t"/></MemoryRouter>;
  const view=render(mount('b'));
  await click('对比基线','combobox');
  await click(/第 2 轮/,'option');
  await waitFor(()=>expect(urls.some(u=>u.endsWith('/a?diff_against=b'))).toBe(true));
  await click('#2');
  await waitFor(()=>expect(urls.some(u=>u.endsWith('/experiments/b'))).toBe(true));
  await click(/评测裁判源码/,'tab');
  await click('在右侧分栏展开');
  expect(screen.getByRole('region',{name:'资料查看器'})).toBeVisible();
  await click(/指标榜单/,'tab');
  await click(/审阅并决策/);
  expect(screen.getByRole('dialog')).toBeVisible();
  view.rerender(mount('other'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('region',{name:'资料查看器'})).toBeNull();
});
it('F08 裁判脚本已更新后切系列仍保留最后一次审阅内容',async()=>{
  const first={...sample};
  const second={...sample,id:'second',title:'第二系列',verifier_script:'print(3)'};
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.includes('/experiment-series/second')) return Response.json(second);
    if(url.includes('/experiment-series/s')) return Response.json(first);
    if(url.includes('/experiment-series')) return Response.json([first,second]);
    if(url.includes('/experiments')) return Response.json({enabled:true,items:[]});
    if(url.includes('/map')) return Response.json({nodes:[node]});
    return Response.json(task);
  }));
  render(<MemoryRouter><EmbeddedResearchExperiments branchId="b" taskId="t"/></MemoryRouter>);
  await click(/评测裁判源码/,'tab');
  await click('在右侧分栏展开');
  const viewer=screen.getByRole('region',{name:'资料查看器'});
  expect(viewer).toHaveTextContent('print(1)');
  first.verifier_script='print(2)';
  first.verifier_sha256='updated';
  act(()=>publishExperiment({task_id:'t',branch_id:'b',series_id:first.id,status:'draft'}));
  await waitFor(()=>expect(viewer).toHaveTextContent('print(2)'));
  await click('切换系列','combobox');
  await click('第二系列','option');
  expect(await screen.findByRole('heading',{name:'第二系列'})).toBeVisible();
  expect(viewer).toHaveTextContent('print(2)');
});
it('F08 对话预览支持新指标和历史结论',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url==='/old'?{legacy:true,result:{conclusion:'早期结论',cases:[]}}:
    {...run,verdict:'keep',metrics:{primary_value:2,values:{score:2},constraints_passed:true}})));
  for(const endpoint of ['/old','/new']){
    const view=render(<div>{renderDomainPreview({kind:'research_experiment',id:endpoint,label:'实验',endpoint,fullUrl:endpoint})}</div>);
    expect(await within(view.container).findByText(endpoint==='/old'?'早期结论':'采纳')).toBeVisible();
    view.unmount();
  }
});

function deferredResponse(){
  let resolve!: (value:Response)=>void;
  const promise=new Promise<Response>(done=>{resolve=done});
  return {resolve,promise};
}
const side='side-branch';
const sideTask={...task,viewed_branch_id:side,viewed_branch_name:'实验分支',head:{...task.head,branch_id:side}};
const branchHandlers=(options:{
  branches:()=>Promise<Response>|Response;
  bind?:(body:Record<string,unknown>)=>Promise<Response>|Response;
})=>{
  const reads:string[]=[], bindings:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
    reads.push(url);
    if(url.endsWith('/branches')) return options.branches();
    if(url.endsWith('/conversation/bind')){
      bindings.push(JSON.parse(String(init?.body)));
      return options.bind?.(bindings[bindings.length-1])??Response.json({conversation:{id:'accidental-new-chat'}});
    }
    if(url.endsWith('/snapshot')) return Response.json({event_cursor:7});
    if(url.includes('/map')) return Response.json({revision_id:'h',branch_id:side,number:1,nodes:[node]});
    if(url.includes('/experiments')) return Response.json({enabled:true,items:[]});
    if(url.includes('/experiment-series')) return Response.json([]);
    return Response.json(sideTask);
  }));
  return {reads,bindings};
};
const branchList=(id:string|null)=>Response.json({control_version:1,items:[
  {id:'b',active_conversation:{id:'writing-chat'}},
  {id:side,active_conversation:id===null?null:{id}},
]});
function CurrentRoute(){
  const {pathname,search}=useLocation();
  return <output aria-label="当前网址">{pathname+search}</output>;
}
function branchPage(component:'workbench'|'map'|'experiments'){
  return render(<MemoryRouter initialEntries={[`/research/t${component==='workbench'?'':`/${component}`}?tab=map&branch=${side}`]}>
    <Routes><Route path="/research/:taskId" element={<ResearchPage/>}/>
      <Route path="/research/:taskId/map" element={<ResearchMapPage/>}/>
      <Route path="/research/:taskId/experiments" element={<ResearchExperimentsPage/>}/>
      <Route path="/chat/:conversationId" element={<CurrentRoute/>}/>
    </Routes>
  </MemoryRouter>);
}

it('P1-1 未完成查询或查询失败时，非写入分支不得新建会话',async()=>{
  const pending=deferredResponse();
  const {bindings}=branchHandlers({branches:()=>pending.promise});
  branchPage('workbench');
  const start=await screen.findByRole('button',{name:'在对话中发起实验'});
  expect(start,'未完成分支查询不能把活跃会话覆盖成历史').toBeDisabled();
  expect(start).toHaveAttribute('title','正在核对分支会话');
  fireEvent.click(start);
  expect(bindings).toHaveLength(0);
  await act(async()=>pending.resolve(Response.json({detail:'不可读'},{status:503})));
  await waitFor(()=>expect(start).toHaveAttribute('title','分支会话读取失败'));
  expect(start).toBeDisabled();
  fireEvent.click(start);
  expect(bindings).toHaveLength(0);
});

it.each(['map','experiments'] as const)('P1-1 独立 %s 只订阅当前分支对话',async(component)=>{
  const streams:string[]=[];
  class Stream extends EventTarget {
    constructor(url:string){super();streams.push(url)}
    close(){}
  }
  vi.stubGlobal('EventSource',Stream);
  const {bindings}=branchHandlers({branches:()=>branchList('side-chat')});
  branchPage(component);
  await waitFor(()=>expect(streams).toEqual(['/api/conversations/side-chat/events?after=7']));
  if(component==='map'){
    await click('在对话中发起实验');
    expect(await screen.findByLabelText('当前网址')).toHaveTextContent('/chat/side-chat?followup_node=n&followup_intent=experiment');
    expect(bindings).toHaveLength(0);
  }
});

it('P1-1 绑定冲突后重新核对分支，以并发建好的会话继续',async()=>{
  let current:string|null=null;
  const {bindings,reads}=branchHandlers({branches:()=>branchList(current),bind:()=>{
    current='concurrent-chat';
    return Response.json({detail:'请刷新后重试'},{status:409});
  }});
  branchPage('workbench');
  await waitFor(()=>expect(screen.getByRole('button',{name:'在对话中发起实验'})).toBeEnabled());
  await click('在对话中发起实验');
  expect(await screen.findByText('请刷新后重试')).toBeVisible();
  await waitFor(()=>expect(reads.filter(url=>url.endsWith('/branches')).length).toBeGreaterThan(1));
  await waitFor(()=>expect(screen.getByRole('button',{name:'在对话中发起实验'})).toBeEnabled());
  await click('在对话中发起实验');
  expect(await screen.findByLabelText('当前网址')).toHaveTextContent('/chat/concurrent-chat?followup_node=n&followup_intent=experiment');
  expect(bindings).toEqual([{mode:'new',branch_id:side,operation_id:expect.any(String),expected_control_version:1}]);
});

it('P1-2 非开放任务可确认未知实验已停，且不能开启新迭代、归档或复现',async()=>{
  const unknown={...run,status:'unknown'};
  const {writes}=fixture({status:'locked',leaderboard:[unknown,{...run,id:'done',status:'completed',iteration_no:2}]},false,
    {readTask:()=>({...task,status:'awaiting_acceptance'})});
  page();
  const confirm=await screen.findByRole('button',{name:'确认已停（解锁交付）'});
  expect(confirm,'待验收任务仍需清除未知状态才能解除交付阻塞').toBeEnabled();
  expect(screen.getByRole('button',{name:'开启有界自动迭代'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'归档系列'})).toBeDisabled();
  fireEvent.click(confirm);
  change('核验说明（必填）','执行器已停。');
  await click('确认已停止');
  expect(writes[0].body).toMatchObject({action:'acknowledge_stop',reason:'执行器已停。',expected_control_version:1});
  await click('#2');
  expect(await screen.findByRole('button',{name:'原样复现'})).toBeDisabled();
});

it('P1-2 任务暂停时仍可驳回、取消与中止；审批及归档保持禁用',async()=>{
  const {writes}=fixture({status:'locked',leaderboard:[run],auto_loop_config:{enabled:true}},false,
    {readTask:()=>({...task,status:'paused'}),enabled:false});
  page();
  expect(await screen.findByRole('button',{name:/审阅并决策/})).toBeDisabled();
  expect(await screen.findByRole('button',{name:'归档系列'})).toBeDisabled();
  for(const [name,confirm,action] of [
    ['驳回提案','确认驳回提案','reject'],['取消运行','确认取消运行','cancel'],['中止自动迭代','确认中止','stop'],
  ]){
    const button=screen.getByRole('button',{name});
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await click(confirm);
    await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(writes.at(-1)?.body).toMatchObject({action});
  }
});

it.each([true,false])('P1-2 早期未知实验是否能收尾只取决于分支是否归档（%s）',async(archived)=>{
  fixture({},false,{readTask:()=>({...task,status:'closed',viewed_branch_archived:archived}),
    legacy:[{id:'legacy',legacy:true,status:'unknown',question:'历史实验',image:'早期镜像',script_sha256:'abc'}]});
  page('experiments&attempt=legacy');
  const control=await screen.findByRole('button',{name:'确认已停（解锁交付）'});
  if(archived) expect(control).toBeDisabled();
  else expect(control).toBeEnabled();
});

it('P2-3 审阅中任务变只读仍可驳回，归档后驳回也禁用',async()=>{
  let readonly=false, archived=false;
  const {writes}=fixture({status:'locked',leaderboard:[run]},false,{readTask:()=>({...task,status:readonly?'paused':'open',viewed_branch_archived:archived})});
  page();
  await click(/审阅并决策/);
  const dialog=within(screen.getByRole('dialog'));
  readonly=true;
  const update=()=>publishExperiment({task_id:'t',branch_id:'b',series_id:'s',status:'awaiting_approval'});
  act(update);
  await waitFor(()=>expect(dialog.getByRole('button',{name:'批准运行'})).toBeDisabled());
  expect(dialog.getByRole('button',{name:'驳回提案'})).toBeEnabled();
  archived=true;
  act(update);
  expect(await dialog.findByText('当前分支已归档为只读')).toBeVisible();
  const reject=dialog.getByRole('button',{name:'驳回提案'});
  expect(reject).toBeDisabled();
  fireEvent.click(reject);
  expect(writes).toHaveLength(0);
});

it('P2-4 关闭删除提示不移除墓碑，重复推送和迟到列表不复活条目',async()=>{
  const {urls}=fixture();
  page('experiments&series=s');
  await screen.findByRole('heading',{name:'初始系列'});
  const deletion=()=>publishExperiment({task_id:'t',branch_id:'b',series_id:'s',status:'deleted'});
  act(deletion);
  expect(await screen.findByText(/空草稿已删除/)).toBeVisible();
  await click('知道了');
  expect(screen.queryByText(/空草稿已删除/)).not.toBeInTheDocument();
  urls.length=0;
  await act(async()=>deletion());
  expect(screen.queryByText(/空草稿已删除/)).not.toBeInTheDocument();
  expect(screen.queryByRole('heading',{name:'初始系列'})).not.toBeInTheDocument();
  expect(urls.some(u=>u.endsWith('/experiment-series/s'))).toBe(false);
});

it('P2-5 切换对比保留运行详情，链接使用编码路径与耗时不折行',async()=>{
  const compare=deferredResponse();
  fixture({status:'locked',leaderboard:[
    {...run,duration_ms:138,source_revision_id:'rev/old?',evidence_id:'proof/#1'},
    {...run,id:'b',iteration_no:2},
  ]},false,{compare:()=>compare.promise});
  page();
  await click('对比基线','combobox');
  await click(/第 2 轮/,'option');
  expect(screen.getByRole('heading',{name:'第 1 轮运行详情'})).toBeVisible();
  expect(screen.getByRole('link',{name:/固定研究版本/})).toHaveAttribute('href','/research/t?tab=map&branch=b&revision=rev%2Fold%3F');
  expect(screen.getByRole('link',{name:/查看实验回执/})).toHaveAttribute('href','/research/t/evidence/proof%2F%231');
  expect(screen.getByRole('cell',{name:'138ms'})).toHaveClass('whitespace-nowrap');
  await act(async()=>compare.resolve(Response.json({...run,diff_against_id:'b',unified_diff:'+ 新对比结果'})));
  expect(await screen.findByText('+ 新对比结果')).toBeVisible();
});

it('P2-6 同系列在分栏全屏打开裁判时切换到裁判子页签',async()=>{
  fixture({status:'locked'});
  page('experiments&branch=b&series=s');
  await click(/评测裁判源码/,'tab');
  await click('在右侧分栏展开');
  await click(/指标榜单/,'tab');
  expect(screen.getByRole('tab',{name:/指标榜单/})).toHaveAttribute('aria-selected','true');
  await click(/全屏打开/,'link');
  await waitFor(()=>expect(screen.getByRole('tab',{name:/评测裁判源码/})).toHaveAttribute('aria-selected','true'));
});

it('P2-1 拓扑导图对仅含新系列的节点计数',async()=>{
  fixture();
  page('map');
  await click('导图视图');
  expect(await screen.findByText(/1 子议题（0 已入成果 · 1 含实验）/)).toBeVisible();
});

it('P2-7 地图的早期实验链接使用中文状态',async()=>{
  fixture({},false,{mapNodes:[{...node,linked_experiments:[{id:'legacy',status:'unknown',question:'早期记录'}]}]});
  page('map');
  expect(await screen.findByRole('link',{name:/早期记录 · 状态未知/})).toBeVisible();
});

it('P1-1 409 后仍无活跃会话时重新绑定须用新操作标识，且清除上次错误',async()=>{
  let readsAtConflict=0;
  const pending=deferredResponse();
  const {reads,bindings}=branchHandlers({branches:()=>branchList(null),bind:()=>{
    if(!readsAtConflict){
      readsAtConflict=reads.filter(url=>url.endsWith('/branches')).length;
      return Response.json({detail:'会话版本已变化'},{status:409});
    }
    return pending.promise;
  }});
  branchPage('map');
  await waitFor(()=>expect(screen.getByRole('button',{name:'在对话中发起实验'})).toBeEnabled());
  await click('在对话中发起实验');
  expect(await screen.findByText('会话版本已变化')).toBeVisible();
  await waitFor(()=>expect(reads.filter(url=>url.endsWith('/branches')).length).toBeGreaterThan(readsAtConflict));
  await waitFor(()=>expect(screen.getByRole('button',{name:'在对话中发起实验'})).toBeEnabled());
  await click('在对话中发起实验');
  expect(screen.queryByText('会话版本已变化')).toBeNull();
  expect(bindings[1].operation_id).not.toBe(bindings[0].operation_id);
  await act(async()=>pending.resolve(Response.json({conversation:{id:'created-after-refresh'}})));
  expect(await screen.findByLabelText('当前网址')).toHaveTextContent('/chat/created-after-refresh?followup_node=n&followup_intent=experiment');
});

it('P1-1 旧分支列表的空会话不能凭较新的任务版本覆盖',async()=>{
  const pending=deferredResponse();
  const {bindings}=branchHandlers({branches:()=>pending.promise});
  branchPage('map');
  const start=await screen.findByRole('button',{name:'在对话中发起实验'});
  await act(async()=>pending.resolve(Response.json({control_version:0,items:[{id:side,active_conversation:null}]})));
  expect(start,'空会话与用于绑定的任务版本必须相同').toBeDisabled();
  fireEvent.click(start);
  expect(bindings).toHaveLength(0);
});

it('P1-2 新版系列归档后仍禁止收尾，即使列表留有未结记录',async()=>{
  const {writes}=fixture({status:'archived',leaderboard:[{...run,status:'unknown'}],auto_loop_config:{enabled:true}});
  page();
  for(const name of ['确认已停（解锁交付）','中止自动迭代']){
    const button=await screen.findByRole('button',{name});
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title','该实验系列已归档为只读');
    fireEvent.click(button);
  }
  expect(writes).toHaveLength(0);
});

const legacyUnknown={id:'legacy-unknown',legacy:true as const,status:'unknown',question:'早期未知实验',image:'早期镜像',script_sha256:'abc'};
const acknowledge='确认已停（解锁交付）';
it.each(['新版','早期'] as const)('UX01 %s未知轮次的确认操作在详情顶部，不绕过核验',async(kind)=>{
  const legacy=kind==='早期';
  const {writes}=fixture({status:'locked',leaderboard:[{...run,status:'unknown'}]},false,{legacy:legacy?[legacyUnknown]:[]});
  page(legacy?'experiments&attempt='+legacyUnknown.id:'experiments');
  const action=await screen.findByRole('button',{name:acknowledge});
  const hypothesis=screen.getByText(legacy?'实验假设':'本轮单变量假设改动',{selector:'strong',exact:true});
  expect(Boolean(action.compareDocumentPosition(hypothesis)&Node.DOCUMENT_POSITION_FOLLOWING),
    '确认已停必须在假设、日志和脚本之前').toBe(true);
  fireEvent.click(action);
  const dialog=screen.getByRole('dialog');
  expect(within(dialog).getByLabelText('核验说明（必填）')).toBeVisible();
  expect(writes).toHaveLength(0);
});

it('UX01 停止后有未知轮次时显示原因，一键打开真实的未知轮次',async()=>{
  const {writes,urls}=fixture({status:'locked',run_counts:{completed:1,unknown:1},
    auto_loop_config:{enabled:false,stop_reason:'已中止'},
    leaderboard:[{...run,status:'completed'},{...run,id:'unknown',iteration_no:2,status:'unknown'}]});
  page('experiments&view=verifier');
  expect(await screen.findByRole('button',{name:'重新开启'})).toBeDisabled();
  expect(await screen.findByText(/存在未知状态的实验.*确认已停/)).toBeVisible();
  await click('查看第 #2 轮并确认已停');
  expect(await screen.findByRole('heading',{name:'第 2 轮运行详情'})).toBeVisible();
  expect(screen.getByRole('button',{name:'#2'})).toHaveAttribute('aria-pressed','true');
  expect(screen.getByRole('button',{name:acknowledge})).toBeEnabled();
  expect(urls.some(url=>url.endsWith('/experiments/unknown'))).toBe(true);
  expect(writes).toHaveLength(0);
});

it.each([['开启有界自动迭代',{}],['重新开启',{enabled:false,stop_reason:'已中止'}]] as const)(
  'UX01 在途轮次阻塞「%s」时明示原因而不是只写 title',async(label,loop)=>{
    fixture({status:'locked',run_counts:{running:1},auto_loop_config:loop,leaderboard:[{...run,status:'running'}]});
    page();
    expect(await screen.findByRole('button',{name:label})).toBeDisabled();
    expect(await screen.findByText(/有在途实验.*等待.*结束/)).toBeVisible();
    expect(screen.queryByRole('button',{name:/并确认已停/})).toBeNull();
  });

it('UX02 实验系列首次请求失败不误报为零，重试确认成功后才显示空列表',async()=>{
  const pending=deferredResponse();
  let loads=0;
  fixture({},false,{readSeries:()=>++loads===1
    ? Response.json({detail:'系列暂时不可用'},{status:503})
    : pending.promise});
  page();
  expect(await screen.findByText(/系列暂时不可用/)).toBeVisible();
  expect(screen.queryByRole('heading',{name:'实验系列（0）'})).toBeNull();
  expect(screen.queryByText('当前无活跃实验系列。')).toBeNull();
  expect(screen.queryByText(/暂无实验系列/)).toBeNull();
  await click('重试加载实验系列');
  expect(loads).toBe(2);
  expect(screen.queryByText(/暂无实验系列/)).toBeNull();
  await act(async()=>pending.resolve(Response.json([])));
  expect(await screen.findByRole('heading',{name:'实验系列（0）'})).toBeVisible();
  expect(await screen.findByText(/暂无实验系列/)).toBeVisible();
});

it('UX02 关联实验读取失败只在详情区提示，重试成功恢复对应链接',async()=>{
  const pending=deferredResponse();
  let loads=0;
  const {urls}=fixture({},false,{readSeries:()=>++loads===1
    ? Response.json({detail:'关联内容暂时不可用'},{status:503})
    : pending.promise});
  page('map');
  expect(await screen.findByText(/关联内容暂时不可用/)).toBeVisible();
  expect(screen.queryByText('暂无关联实验。')).toBeNull();
  const detail=within(screen.getByRole('heading',{name:'关联实验验证'}).closest('section')!);
  expect(detail.getByRole('alert')).toHaveTextContent('关联实验加载失败');
  await click('重试加载关联实验');
  expect(loads).toBe(2);
  expect(detail.queryByText('暂无关联实验。')).toBeNull();
  await act(async()=>pending.resolve(Response.json([sample])));
  expect(await detail.findByRole('link',{name:/初始系列/})).toHaveAttribute('href',expect.stringContaining('node=n&series=s'));
  expect(detail.queryByRole('alert')).toBeNull();
  expect(urls.filter(url=>url.includes('target_node_id=n'))).toHaveLength(2);
});

it.each([
  ['修订草稿',null,/基本信息与单轮超时/],
  ['修订设计框架',/实验设计框架/,'2. 实验设计框架（5 要素，每项 10–1500 字）'],
  ['切换输入可见性',/只读输入清单/,'3. 输入可见性隔离'],
  ['编辑裁判脚本',/评测裁判源码/,'5. 评测裁判源码 (verifier.py)'],
] as const)('UX03 从%s打开草稿定位对应表单分区',async(button,tab,title)=>{
  fixture();
  page();
  if(tab) await click(tab,'tab');
  const proto=HTMLElement.prototype;
  const saved=Object.getOwnPropertyDescriptor(proto,'scrollIntoView');
  const scroll=vi.fn();
  Object.defineProperty(proto,'scrollIntoView',{configurable:true,value:scroll});
  try{
    await click(button);
    const heading=within(screen.getByRole('dialog')).getByText(title,{exact:typeof title==='string'});
    if(!tab){
      await act(async()=>new Promise<void>(done=>requestAnimationFrame(()=>done())));
      expect(scroll).not.toHaveBeenCalledWith({block:'start'});
      expect(scroll.mock.contexts).not.toContain(heading);
    }else{
      await waitFor(()=>expect(scroll).toHaveBeenCalledWith({block:'start'}));
      expect(scroll.mock.contexts).toContain(heading);
      expect(heading).toHaveClass('bg-[#eef5f2]');
      expect(heading).toHaveFocus();
    }
  }finally{
    if(saved) Object.defineProperty(proto,'scrollIntoView',saved);
    else Reflect.deleteProperty(proto,'scrollIntoView');
  }
});

it.each([false,true])('UX04 基线信息与仅裁判输入分别成项（存在基线：%s）',async(hasBest)=>{
  fixture(hasBest?{best_summary:{id:'best',iteration_no:1,metrics:{primary_value:0.7}}}:{});
  page();
  const card=within(await screen.findByRole('button',{name:/初始系列/}));
  const baseline=card.getByText(hasBest?'最佳 score=0.7':'暂无基线',{exact:true});
  const visibility=card.getByText('含仅裁判输入',{exact:true});
  expect(baseline).not.toBe(visibility);
  expect(visibility).toBeVisible();
});

it('UX04 按节点筛选时早期实验仍折叠可读，且明示未归属节点',async()=>{
  fixture({},false,{legacy:[legacyUnknown]});
  page('experiments&node=n');
  expect(await screen.findByRole('heading',{name:'实验系列（1）'})).toBeVisible();
  const history=await screen.findByRole('button',{name:'早期版本实验（1）'});
  expect(history).toHaveAttribute('aria-expanded','false');
  expect(screen.getByText(/未归属节点/)).toBeVisible();
  fireEvent.click(history);
  await click(/早期未知实验.*历史只读/);
  expect(await screen.findByRole('heading',{name:'早期未知实验'})).toBeVisible();
  expect(screen.getByText(/已按研究地图节点筛选/)).toBeVisible();
  expect(screen.getByRole('button',{name:acknowledge})).toBeEnabled();
});

it('EXEC57 实测指标去掉浮点长尾，保留整数和微小非零值',()=>{
  expect(formatMetric(0.8200000000000001)).toBe('0.82');
  expect(formatMetric(-0.010000000000000009)).toBe('-0.01');
  expect(formatMetric(12345678)).toBe('12345678');
  expect(formatMetric(0.00000001)).toBe('1e-8');
});

it('EXEC57 榜单、较基线及详情按六位有效数字显示，保留正号',async()=>{
  const score=0.8200000000000001;
  const metrics={primary_value:score,delta_vs_baseline:-0.010000000000000009,
    values:{score,cost:score},constraints_passed:true,failed_constraints:[]};
  fixture({status:'locked',metric_spec:{...sample.metric_spec,constraints:[{metric:'cost',op:'<=',value:1}]},
    leaderboard:[{...run,metrics},{...run,id:'b',iteration_no:2,metrics:{...metrics,delta_vs_baseline:0.123456789}}]});
  page();
  const board=within(await screen.findByRole('table'));
  expect(board.getAllByText('0.82')).toHaveLength(2);
  expect(board.getByText('-0.01')).toBeVisible();
  expect(board.getByText('+0.123457')).toBeVisible();
  await click('#1');
  expect(await screen.findByText('score = 0.82')).toBeVisible();
  expect(screen.getByText('cost = 0.82')).toBeVisible();
  expect(screen.getByText(/cost = 0.82（要求/)).toBeVisible();
});

it('EXEC57 手动收起可切换系列，预览自动收起不会覆盖手动选择',async()=>{
  const second={...sample,id:'next',title:'第二系列'};
  fixture({},false,{readSeries:url=>Response.json(url.endsWith('/next')?second:[sample,second])});
  branchPage('experiments');
  await click('收起');
  expect(screen.queryByRole('complementary')).toBeNull();
  await click('切换系列','combobox');
  await click('第二系列','option');
  expect(await screen.findByRole('heading',{name:'第二系列'})).toBeVisible();
  await click(/评测裁判源码/,'tab');
  await click('在右侧分栏展开');
  expect(screen.getByText(/已自动收起左侧实验系列/)).toBeVisible();
  expect(screen.queryByRole('button',{name:'展开系列列表'})).toBeNull();
  await click('关闭 裁判 · 第二系列');
  await click('展开系列列表');
  const list=screen.getByRole('complementary');
  expect(within(list).getByRole('button',{name:/第二系列/})).toHaveAttribute('aria-pressed','true');
  expect(list.parentElement).toHaveClass('lg:grid-cols-[248px_minmax(0,1fr)]','min-[1280px]:grid-cols-[264px_minmax(0,1fr)]',
    'min-[1280px]:grid-cols-[264px_minmax(0,1fr)]');
  await click('在右侧分栏展开');
  expect(screen.queryByRole('complementary')).toBeNull();
  await click('关闭 裁判 · 第二系列');
  expect(screen.getByRole('complementary')).toBeVisible();
});

it('UX04 榜单状态判定和硬约束有窄屏最小列宽，仍可局部横滚',async()=>{
  fixture({status:'locked',
    metric_spec:{...sample.metric_spec,constraints:[{metric:'cost',op:'<=',value:1}]},
    leaderboard:[{...run,status:'completed',verdict:'discard',
      metrics:{primary_value:2,delta_vs_baseline:null,values:{cost:2},constraints_passed:false,
        failed_constraints:[{metric:'cost',op:'<=',value:1}]}}]});
  page();
  const statusHeader=await screen.findByRole('columnheader',{name:'状态 / 判定'});
  const constraintHeader=screen.getByRole('columnheader',{name:'硬约束'});
  expect(statusHeader).toHaveClass('min-w-44');
  expect(constraintHeader).toHaveClass('min-w-24');
  expect(within(screen.getByRole('table')).getByRole('cell',{name:/结果已收录.*舍弃/})).toHaveClass('min-w-44');
  expect(within(screen.getByRole('table')).getByRole('cell',{name:/超标 cost=2/})).toHaveClass('min-w-24');
  expect(screen.getByRole('table').parentElement).toHaveClass('overflow-auto');
});

it('EXEC43 榜单长假设改动使用 line-clamp-3 截断并提供 title 与 legacy 回落',async()=>{
  const longHypothesis='把检索分块窗口从 512 调整为 768 并引入滑窗重叠 128 字符，同时保持向量模型与重排参数完全一致以隔离单变量收益。'.repeat(3);
  const legacyHypothesis='早期假设文本回落验证';
  fixture({status:'locked',
    leaderboard:[
      {...run,id:'a1',iteration_no:1,status:'completed',verdict:'keep',hypothesis_delta:longHypothesis},
      {...run,id:'a2',iteration_no:2,status:'completed',verdict:'discard',hypothesis_delta:null,hypothesis:legacyHypothesis},
    ]});
  page();
  const table=await screen.findByRole('table');
  const clamped=within(table).getByText(longHypothesis);
  expect(clamped.tagName).toBe('DIV');
  expect(clamped).toHaveClass('line-clamp-3','[overflow-wrap:anywhere]');
  expect(clamped).toHaveAttribute('title',longHypothesis);
  expect(clamped.closest('td')).toHaveClass('min-w-36');

  const legacyClamped=within(table).getByText(legacyHypothesis);
  expect(legacyClamped.tagName).toBe('DIV');
  expect(legacyClamped).toHaveClass('line-clamp-3','[overflow-wrap:anywhere]');
  expect(legacyClamped).toHaveAttribute('title',legacyHypothesis);
});
