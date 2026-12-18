import {execFileSync} from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

async function startTask(page: Page) {
  const data = readFileSync(new URL('../../tests/fixtures/research_retrieval_case.json', import.meta.url), 'utf8');
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '问答故障诊断' },
  })).json();
  const imported = await page.request.post('/api/sources/text', {
    data: { title: '固定问答故障样本', content: data, conversation_id: id },
  });
  expect(imported.status()).toBe(201);
  const source = await imported.json();
  const activated = await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'experiment-start', goal: '内部文档问答经常答错，是否该加 reranker？', source_ids: [source.id] },
  });
  expect(activated.status()).toBe(201);
  const task = await activated.json();
  const base = `/api/research-tasks/${task.id}`;
  return { id, source, task, base };
}

test('F09 legacy results remain readable in history but cannot be dispatched again', async ({ page }) => {
  const errors=watch(page);
  const { task, base } = await startTask(page);
  const seed = await page.request.post('/api/__offline/research-experiment/history/' + task.id);
  expect(seed.ok()).toBeTruthy();
  const { id } = await seed.json();
  const response = await page.request.get(base + '/experiments');
  expect(response.status()).toBe(200);
  const collection = await response.json();
  expect(collection).toMatchObject({
    enabled: expect.any(Boolean),
    items: [{ id, legacy: true, series_id: null, case_count: 2, status: 'completed' }],
  });
  const [attempt] = collection.items;
  const detail = await (await page.request.get(base + '/experiments/' + id)).json();
  expect(detail.dataset.cases).toHaveLength(2);
  expect(detail.result).toEqual(attempt.result);
  await page.goto('/research/' + task.id + '?tab=experiments');
  await page.getByRole('button',{name:/早期版本实验/}).click();
  await page.getByRole('button',{name:/历史只读/}).click();
  await expect(page.getByRole('heading', { name: attempt.question })).toBeVisible();
  await expect(page.getByText(attempt.script_sha256.slice(0, 16) + '…', { exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'missing-from-context' })).toContainText('正确片段未进上下文');
  await expect(page.getByRole('row').filter({ hasText: 'visible-misused' })).toContainText('已有证据被误用');
  const denied = await page.request.post(base + '/experiments/' + id, {
    data: { action: 'reproduce', operation_id: 'read-only-history', expected_revision_id: task.head.id,
      expected_control_version: task.control_version },
  });
  expect(denied.status()).toBe(409);
  expect((await (await page.request.get(base + '/experiments')).json()).items).toEqual(collection.items);
  expect(errors).toEqual([]);
});

test('research diagnoses two failures with a real isolated experiment and submits fixed evidence', async ({ page }) => {
  test.skip(process.env.KNOWLEDGEOPS_TEST_SANDBOX !== '1' || process.env.EXPERIMENT_RECEIPT_FIXTURE === '1', 'requires the independent sandbox service');
  test.setTimeout(90000);
  const { id, source, task, base } = await startTask(page);
  const post = async (request_key: string, content: string) => {
    const result = await page.request.post(`/api/conversations/${id}/messages`, { data: { request_key, content } });
    expect(result.status()).toBe(202);
    return await result.json();
  };
  const first = await post('experiment-explore', '请分析固定样本并设计能判断两类原因的检查。');
  const events = `/api/runs/${first.id}/events`;
  await page.goto(`/chat/${id}`);
  const lastEventId = await page.evaluate((path) => new Promise<string>((resolve, reject) => {
    const stream = new EventSource(path);
    stream.addEventListener('progress', (event: MessageEvent<string>) => {
      stream.close();
      resolve(event.lastEventId);
    }, { once: true });
    stream.addEventListener('error', () => {
      stream.close();
      reject(new Error('progress stream disconnected before its first event'));
    }, { once: true });
  }), events);
  expect(Number(lastEventId)).toBeGreaterThan(0);
  const explore = await page.request.post(`/api/__offline/research-experiment/run/${first.id}?source_id=${source.id}`);
  expect(await explore.json()).toMatchObject({ status: 'completed' });
  const replay = await page.request.get(events, { headers: { 'Last-Event-ID': lastEventId } });
  const eventText = await replay.text();
  const subsequent = [...eventText.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
  expect(subsequent.length).toBeGreaterThan(0);
  expect(subsequent.every((sequence) => sequence > Number(lastEventId))).toBe(true);
  expect(eventText).toContain('event: closed');
  const [draft] = await (await page.request.get(base + '/experiment-series')).json();
  expect(draft.status).toBe('draft');
  const seriesPath = base + '/experiment-series/' + draft.id;
  const detail = await (await page.request.get(seriesPath)).json();
  expect(detail.verifier_script).toContain('observed_context');
  expect(detail.input_manifest).toMatchObject([{ name: 'cases.json', version_id: source.version_id }]);
  const latest = await (await page.request.get(base)).json();
  const locked = await page.request.post(seriesPath + '/lock', {
    data: { operation_id: 'experiment-lock', expected_control_version: latest.control_version },
  });
  expect(locked.status()).toBe(200);
  expect(await locked.json()).toMatchObject({ status: 'locked', verifier_sha256: draft.verifier_sha256 });
  const proposal = await post('experiment-propose', '裁判已锁定，请提出第 1 轮实验。');
  const prepared = await page.request.post(
    '/api/__offline/research-experiment/run/' + proposal.id + '?source_id=' + source.id + '&series_id=' + draft.id,
  );
  expect(await prepared.json()).toMatchObject({ status: 'completed' });
  const listAttempts = async () => (await (await page.request.get(base + '/experiments')).json()).items;
  const [attempt] = await listAttempts();
  expect(attempt).toMatchObject({ legacy: false, series_id: draft.id, status: 'awaiting_approval' });
  await page.goto('/research/' + task.id + '?tab=experiments');
  const approveAndExecute = async (attemptId: string) => {
    await page.getByRole('button', { name: /审阅并决策/ }).click();
    const approval = page.getByRole('dialog', { name: '审阅实验提案' });
    const approved = page.waitForResponse(response => response.request().method() === 'POST'
      && response.url().endsWith('/experiments/' + attemptId));
    await approval.getByRole('button', { name: '批准运行' }).click();
    expect((await approved).status()).toBe(200);
    await expect(approval).toHaveCount(0);
    const run = await page.request.post('/api/__offline/research-experiment/execute/' + attemptId);
    expect(run.ok()).toBeTruthy();
    const completed = await (await page.request.get(base + '/experiments/' + attemptId)).json();
    expect(completed).toMatchObject({ status: 'completed', exit_code: 0,
      metrics: { values: { hit_count: 2, missing: 1, misused: 1 } } });
    const cases = await page.request.get(base + '/experiments/' + attemptId + '/artifacts/cases.json');
    expect(cases.status()).toBe(200);
    expect(await cases.json()).toEqual({
      'missing-from-context': { observed: false, reranked: true, fault: 'retrieval_or_context_selection' },
      'visible-misused': { observed: true, reranked: true, fault: 'answer_misuse' },
    });
    return completed;
  };
  const completed = await approveAndExecute(attempt.id);
  expect(completed.verdict).toBe('keep');
  await page.reload();
  await page.getByRole('link', { name: /查看实验回执和全部指标/ }).click();
  await expect(page.getByRole('heading', { name: '独立实验结果' })).toBeVisible();
  await expect(page.getByText('输入 SHA256 · ' + completed.input_sha256)).toBeVisible();
  await page.goBack();
  await page.getByRole('button', { name: '原样复现', exact: true }).click();
  await page.getByRole('dialog', { name: '原样复现' }).getByRole('button', { name: '创建复现运行' }).click();
  await expect(page.getByRole('dialog', { name: '原样复现' })).toHaveCount(0);
  const [reproduced] = await listAttempts();
  expect(reproduced).toMatchObject({
    status: 'awaiting_approval', reproduced_from: attempt.id,
    input_sha256: attempt.input_sha256, script_sha256: attempt.script_sha256, image: attempt.image,
  });
  expect(reproduced.id).not.toBe(attempt.id);
  const reproduction = await approveAndExecute(reproduced.id);
  expect(reproduction.metrics.values).toEqual(completed.metrics.values);
  expect(reproduction.verdict).toBe('discard');

  const final = await post('experiment-interpret', '核对真实实验结果，修订建议并提交成果。');
  const execution = await page.request.post(
    `/api/__offline/research-experiment/run/${final.id}?source_id=${source.id}&attempt=${attempt.id}`,
  );
  expect(await execution.json()).toMatchObject({ status: 'completed', outcome: { kind: 'research_delivery' } });
  await page.goto('/research/' + task.id + '?tab=map');
  const node = page.getByRole('article').filter({ has: page.getByRole('heading', { name: draft.title }) });
  await expect(node.getByText('只对候选中已有正确片段但被截断的案例试点重排；已有证据被回答误用时，优先核对生成约束。')).toBeVisible();
  await expect(node.getByRole('link', { name: '固定问答故障样本' })).toBeVisible();
  await expect(node.locator('a[href$="/evidence/' + completed.evidence_id + '"]')).toBeVisible();
  await page.goto('/chat/' + id);
  const card = page.getByRole('region', { name: '本次产出与变更' }).last();
  await expect(page.getByRole('link', { name: '查看研发成果', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '展开', exact: true }).click();
  await card.getByRole('link', { name: '查看成果', exact: true }).click();
  const preview = page.getByRole('region', { name: '资料查看器' });
  await expect(preview.getByRole('heading', { name: '问答错因诊断与重排建议' })).toBeVisible();
  await preview.getByRole('link', { name: '全屏打开' }).click();
  const review = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '问答错因诊断与重排建议' }),
  });
  await expect(review.getByText('待验收', { exact: true })).toBeVisible();
  await expect(review.getByText(/夹具只改变排序/)).toBeVisible();
  const reason = '已分别回查资料、实验回执和修订建议。';
  await review.getByRole('textbox', { name: /验收备注/ }).fill(reason);
  const receipt = page.waitForResponse(response => response.url().endsWith('/review') && response.request().method() === 'POST');
  await review.getByRole('button', { name: /通过验收/ }).click();
  const accepted = await receipt;
  expect(accepted.request().postDataJSON().reason).toBe(reason);
  expect((await accepted.json()).acceptance_commit_id).toBeTruthy();
  await expect(review.getByRole('button', { name: /一键转为知识库草稿/ })).toBeVisible();
  expect((await (await page.request.get(base)).json()).status).toBe('completed');
});

const output=process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS??'../artifacts/verification/current/screenshots';
async function seed(page:Page){
  const task=await startTask(page);
  async function advance(series?:string){
    const submitted=await page.request.post('/api/conversations/'+task.id+'/messages',{data:{
      request_key:crypto.randomUUID(),content:series?'请提出一轮实验。':'分析样本，起草实验。',
    }});
    expect(submitted.status()).toBe(202);
    const run=await submitted.json();
    const result=await page.request.post('/api/__offline/research-experiment/run/'+run.id+'?source_id='+task.source.id+(series?'&series_id='+series:''));
    expect(await result.json()).toMatchObject({status:'completed'});
  }
  await advance();
  const [draft]=await (await page.request.get(task.base+'/experiment-series')).json();
  expect(draft.status).toBe('draft');
  return {...task,draft,advance,series:task.base+'/experiment-series/'+draft.id,url:'/research/'+task.task.id+'?tab=experiments&series='+draft.id};
}
async function verifyViewport(page:Page,width:number){
  // 代码和榜单按预览允许在自身容器内滚动，不允许将页面、面板或对话框撑宽。
  const bounds=await page.evaluate(()=>{
    const panels=[document.documentElement,...document.querySelectorAll<HTMLElement>(
      '.object-primary, [aria-label="独立实验工作区"], .split-preview-pane, [role="dialog"], dialog[open]',
    )];
    return {width:innerWidth,overflows:panels.filter(el=>el.scrollWidth>el.clientWidth).map(el=>[
      el.tagName,el.className,el.scrollWidth,el.clientWidth,
    ])};
  });
  expect(bounds).toEqual({width,overflows:[]});
}
async function capture(page:Page,name:string,width=1440){
  await page.setViewportSize({width,height:width===390?844:1080});
  const target=name==='metrics'?page.getByRole('progressbar').first():page.getByRole('region',{name:'独立实验工作区'});
  await target.evaluate(el=>el.scrollIntoView({block:'start'}));
  await verifyViewport(page,width);
  await page.screenshot({path:output+'/experiment-'+name+'-'+width+'.png',animations:'disabled'});
}
function watch(page:Page,expectedMap?:string){
  const errors:string[]=[];
  let confirmedConflict=false;
  page.on('response',r=>{
    if(r.status()===404) errors.push(r.url());
    if(r.status()===409 && r.request().method()==='POST' && new URL(r.url()).pathname===expectedMap){
      confirmedConflict=true;
    }
  });
  page.on('console',m=>{
    if(m.type()!=='error') return;
    // Chromium 会把预期的前提锁 409 也报告为网络错误；仅识别刚验证的同一 URL 的一条网络消息。
    if(confirmedConflict && m.location().url && new URL(m.location().url).pathname===expectedMap
      && /^Failed to load resource: the server responded with a status of 409\b/.test(m.text())){
      confirmedConflict=false;
      return;
    }
    errors.push(m.text());
  });
  page.on('pageerror',e=>errors.push(e.message));
  return errors;
}
test('F10 F14 草稿修订、输入隔离、锁定与跨窗口删除',async({page,context})=>{
  test.skip(process.env.KNOWLEDGEOPS_TEST_SANDBOX!=='1','需要启用离线实验提案');
  test.setTimeout(120000);
  const errors=watch(page);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const {url,series}=await seed(page);
  await page.goto(url);
  await expect(page.getByText('1. 可证伪假设')).toBeVisible();
  await capture(page,'design');
  const dialog=page.getByRole('dialog');
  await page.setViewportSize({width:390,height:844});
  for(const [tabName,action,section] of [
    [/实验设计框架/,'修订设计框架',/实验设计框架（5 要素/],
    [/只读输入清单/,'切换输入可见性',/输入可见性隔离/],
    [/评测裁判源码/,'编辑裁判脚本',/评测裁判源码/],
  ] as const){
    await page.getByRole('tab',{name:tabName}).click();
    await button(action).click();
    const target=dialog.getByRole('heading',{name:section});
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    expect(await target.evaluate(el=>el.closest('form')!.parentElement!.scrollTop)).toBeGreaterThan(0);
    await verifyViewport(page,390);
    if(action==='切换输入可见性'){
      await page.screenshot({path:output+'/experiment-editor-focus-390.png',animations:'disabled'});
    }
    await dialog.getByRole('button',{name:'返回',exact:true}).click();
  }
  await page.setViewportSize({width:1440,height:1080});
  await page.getByRole('tab',{name:/实验设计框架/}).click();
  await button('修订草稿').click();
  await dialog.getByLabel('系列标题').fill('固定样本重排对照');
  await capture(page,'editor');
  await capture(page,'editor',390);
  await page.setViewportSize({width:1440,height:1080});
  await dialog.getByRole('combobox',{name:/cases.json/}).click();
  await page.getByRole('option',{name:'仅裁判可见'}).click();
  const patch=page.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().endsWith(series));
  await button('保存草稿修订').click();
  const saved=await patch;
  expect(saved.status()).toBe(200);
  expect(saved.request().postDataJSON()).toEqual({
    title:'固定样本重排对照',input_visibilities:{'cases.json':'verifier_only'},
    operation_id:expect.any(String),expected_control_version:expect.any(Number),
  });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'固定样本重排对照'})).toBeVisible();
  expect((await (await page.request.get(series)).json()).input_manifest[0].visibility).toBe('verifier_only');
  await button('锁定评测裁判').click();
  await expect(dialog).toContainText('1 份仅裁判可见');
  await button('确认锁定评测裁判').click();
  await expect(page.getByText('评测裁判已锁定',{exact:true})).toBeVisible();
  const second=await seed(page);
  await page.goto(second.url);
  const remote=await context.newPage();
  const remoteErrors=watch(remote);
  await remote.goto(second.url);
  const chat=await context.newPage();
  const chatErrors=watch(chat);
  await chat.goto('/chat/'+second.id);
  await chat.getByRole('button',{name:/^在右侧查看研发任务/}).click();
  const side=chat.frameLocator('iframe[title^="研发工作台"]');
  await side.getByRole('tab',{name:/^研究地图/}).click();
  const target=side.locator(`[data-map-node="${second.draft.target_node_id}"]`);
  const badge=target.getByRole('link',{name:'1 个实验系列',exact:true});
  const linked=side.getByRole('link').filter({hasText:second.draft.title});
  await expect(badge).toBeVisible();
  await target.locator('button[aria-pressed]').click();
  await expect(linked).toBeVisible();
  await remote.getByRole('tab',{name:/评测裁判源码/}).click();
  await remote.getByRole('button',{name:'在右侧分栏展开'}).click();
  await expect(remote.getByRole('region',{name:'资料查看器'})).toBeVisible();
  await button('删除空草稿').click();
  const deletion=page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().endsWith(second.series));
  await button('确认删除空草稿').click();
  const removed=await deletion;
  expect(removed.request().postDataJSON()).toEqual({operation_id:expect.any(String),expected_control_version:expect.any(Number)});
  expect(await removed.json()).toEqual({deleted:true,series_id:second.draft.id});
  for(const tab of [page,remote]){
    await expect(tab.getByRole('heading',{name:'实验系列（0）'})).toBeVisible({timeout:15000});
    await expect(tab.getByRole('region',{name:'资料查看器'})).toHaveCount(0);
    await expect(tab).not.toHaveURL(/series=/);
    await expect(tab.getByRole('tab',{name:/独立实验.*0/})).toBeVisible();
  }
  await expect(badge).toHaveCount(0,{timeout:15000});
  await expect(linked).toHaveCount(0);
  await expect(side.getByText('暂无关联实验。',{exact:true})).toBeVisible();
  await remote.getByRole('button',{name:'知道了',exact:true}).click();
  await expect(remote.getByText(/空草稿已删除，/)).toHaveCount(0);
  await expect(remote.getByRole('heading',{name:'实验系列（0）'})).toBeVisible();
  expect([...errors,...remoteErrors,...chatErrors]).toEqual([]);
});
test('F11 F12 F14 真库审批、离线历史回执、复核、迭代、地图锁与归档',async({page})=>{
  test.skip(process.env.EXPERIMENT_RECEIPT_FIXTURE!=='1','仅在临时库历史回执场景运行');
  test.setTimeout(150000);
  const {url,draft,advance,base,task}=await seed(page);
  const errors=watch(page,base+'/map');
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const dialog=page.getByRole('dialog');
  const tab=(name:RegExp)=>page.getByRole('tab',{name});
  const action=async(label:string,confirm:string,reason?:string)=>{
    await button(label).click();
    if(reason) await dialog.getByRole('textbox').fill(reason);
    const pending=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes(base+'/'));
    await dialog.getByRole('button',{name:confirm,exact:true}).click();
    const response=await pending;
    expect(response.status(),await response.text()).toBe(200);
    await expect(dialog).toHaveCount(0);
    return response.json();
  };
  await page.goto(url);
  await action('锁定评测裁判','确认锁定评测裁判');
  await advance(draft.id);
  await page.reload();
  await expect(tab(/独立实验.*待处理/)).toBeVisible();
  const reject=await action('驳回提案','确认驳回提案','请核对样本');
  expect(reject).toMatchObject({status:'cancelled',reason:'请核对样本'});
  await advance(draft.id);
  await page.reload();
  const approved=await action('审阅并决策（批准 / 驳回）','批准运行','不应写入');
  expect(approved).toMatchObject({status:'approved',reason:null});
  const chat=task.home_conversation_id;
  // exec18 的领取者不是 exec16 的模拟 Worker，必须由原领取者释放运行槽。
  const submitted=await page.request.post('/api/conversations/'+chat+'/messages',{
    data:{request_key:crypto.randomUUID(),content:'请把实验约束限定为仅限内部样本'},
  });
  expect(submitted.status()).toBe(202);
  const focus=await submitted.json();
  // 全局前提摘要只涵盖目标和约束。单改研究范围不会触发人工复核。
  const changed=await page.request.post('/api/__offline/exec18/research-focus/'+focus.id,{
    data:{constraints:'仅限内部样本'},
  });
  expect(changed.ok(),await changed.text()).toBeTruthy();
  const cleanup=await page.request.post('/api/__offline/exec16-cleanup/'+chat);
  expect(cleanup.ok(),await cleanup.text()).toBeTruthy();
  // 会话内可能还有队列中的运行；只以这次领取的运行是否释放为准。
  expect((await cleanup.json()).cleaned).toBeGreaterThanOrEqual(1);
  const released=await page.request.get('/api/runs/'+focus.id);
  expect(released.ok(),await released.text()).toBeTruthy();
  expect(await released.json()).toMatchObject({id:focus.id,status:'cancelled'});
  expect((await (await page.request.get(base)).json()).head.state.brief.constraints).toBe('仅限内部样本');
  execFileSync('/workspace/.venv/bin/python',['tests/experiment_receipt.py',draft.id,approved.id]);
  const recorded=await page.request.get(base+'/experiments/'+approved.id);
  expect(recorded.status()).toBe(200);
  expect(await recorded.json()).toMatchObject({
    series_id:draft.id, status:'completed', verdict:'needs_review', metrics:{values:{hit_count:2}},
  });
  await page.reload();
  const review=await action('人工复核：采纳 / 舍弃','舍弃','范围改变');
  expect(review).toMatchObject({id:approved.id,verdict:'discard'});
  await action('写入节点已排除方向','写入研究地图','样本范围已经变化');
  await tab(/实验设计框架/).click();
  await expect(page.getByText(/样本范围已经变化/)).toBeVisible();
  await tab(/指标榜单/).click();
  const copy=await action('原样复现','创建复现运行');
  expect(copy.reproduced_from).toBe(approved.id);
  await expect(page.getByText('脚本一致')).toBeVisible();
  await action('取消运行','确认取消运行');
  await button('#2').click();
  await tab(/完整脚本/).click();
  await expect(page.getByText(/work\/rankings.json/)).toBeVisible();
  await tab(/运行日志/).click();
  await expect(page.getByText('2 cases reviewed')).toBeVisible();
  await tab(/图表与数据/).click();
  await button('右侧分栏预览').first().click();
  await expect(page.getByRole('region',{name:'资料查看器'})).toContainText('hit_count');
  await capture(page,'split');
  await page.reload();
  await action('开启有界自动迭代','签发独立预算袋并启动');
  await expect(page.getByRole('progressbar')).toHaveCount(3);
  await capture(page,'board-loop');
  await capture(page,'board-loop',390);
  const statusColumn=page.getByRole('columnheader',{name:'状态 / 判定',exact:true});
  const constraintColumn=page.getByRole('columnheader',{name:'硬约束',exact:true});
  expect(await statusColumn.evaluate(el=>el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(112);
  expect(await constraintColumn.evaluate(el=>el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(160);
  expect(await statusColumn.evaluate(el=>{
    const box=el.closest('table')!.parentElement!;
    return box.scrollWidth>box.clientWidth && getComputedStyle(box).overflowX==='auto';
  })).toBe(true);
  await statusColumn.scrollIntoViewIfNeeded();
  await verifyViewport(page,390);
  await page.screenshot({path:output+'/experiment-board-columns-390.png',animations:'disabled'});
  await capture(page,'metrics',390);
  await page.setViewportSize({width:1440,height:1080});
  await page.getByRole('link',{name:/前往研究地图节点/}).click();
  const badge=page.getByRole('link',{name:/3 轮/,exact:false}).first();
  await expect(badge).toHaveAttribute('href',/tab=experiments.*node=/);
  await page.locator('[data-map-node]').first().scrollIntoViewIfNeeded();
  await verifyViewport(page,1440);
  await page.screenshot({path:output+'/experiment-map-1440.png',animations:'disabled'});
  await badge.click();
  await expect(page).toHaveURL(new RegExp('node='+draft.target_node_id));
  await expect(page.getByRole('button',{name:'清除筛选'})).toBeVisible();
  await page.getByRole('link',{name:/前往研究地图节点/}).click();
  await button('在对话中发起实验').click();
  await expect(page).toHaveURL(/followup_node=.*followup_intent=experiment/);
  await expect(page.getByText(/针对节点《.*》起草或推进独立实验/)).toBeVisible();
  await button('移除地图追问锚点').click();
  await expect(page).not.toHaveURL(/followup_/);
  expect(errors).toEqual([]);
  await page.goto('/research/'+task.id+'?tab=map');
  await button('编辑主题').click();
  await page.getByLabel('具体问题').fill('新问题会破坏实验前提');
  const conflict=page.waitForResponse(r=>r.url().endsWith('/map')&&r.request().method()==='POST');
  await button('保存修改').click();
  const blocked=await conflict;
  expect(blocked.status()).toBe(409);
  expect(await blocked.json()).toMatchObject({code:'experiment_premise_locked'});
  await expect(page.getByRole('alert')).toContainText('实验前提已锁定');
  const locked=page.getByRole('link',{name:/查看锁定前提的实验/});
  await expect(locked).toHaveAttribute('href',new RegExp('series='+draft.id));
  await locked.click();
  await action('中止自动迭代','确认中止');
  await action('重新开启','签发独立预算袋并启动');
  await action('中止自动迭代','确认中止');
  await action('归档系列','确认归档系列');
  await expect(page.getByRole('button',{name:/已归档实验系列/})).toHaveAttribute('aria-expanded','true');
  await expect(button('开启有界自动迭代')).toBeDisabled();
  await expect(button('原样复现')).toBeDisabled();
  expect(errors).toEqual([]);
});
