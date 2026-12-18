import { execFileSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { openConversationActions } from './conversation-actions';

const evidence = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/exec18/screenshots';

async function capture(page: Page, name: string, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `${evidence}/${name}-${width}.png`, animations: 'disabled', fullPage: true });
}

async function expectPolicyMenuInViewport(page: Page, width: number) {
  const menu = page.getByRole('menu', { name: '知识变更确认策略' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(3);
  const bounds = await menu.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
  return bounds;
}

test.afterEach(async ({ request }, info) => {
  for (const item of info.annotations.filter(({ type }) => type === 'exec18-conversation')) {
    if (item.description) await request.post(`/api/__offline/exec16-cleanup/${item.description}`);
  }
});

for (const width of [1440, 390]) {
  test(`phase 3 chat, live research and deletion at ${width}px`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const height = width === 390 ? 844 : 1000;
    await page.setViewportSize({ width, height });
    const preview = await context.newPage();
    await preview.setViewportSize({ width, height });
    await preview.goto('file:///workspace/docs/plans/chat-foundation-phase3-preview.html');
    for (const [name, state] of [
      ['process', { scene: 'process' }],
      ['context', { scene: 'process', activePopover: 'context' }],
      ['knowledge', { scene: 'knowledge' }],
      ['research', { scene: 'research', researchTab: 'workspace', briefShowInitialGoal: true, briefShowBoundaries: true }],
      ['delete-running', { scene: 'live', deleteModal: 'running' }],
      ['learning', { scene: 'learning' }],
    ] as const) {
      await preview.evaluate(({ state, mobile }) => {
        const app = window as unknown as { setState: (state: object) => void };
        app.setState({ activePopover: null, deleteModal: null, ...state, mobile, barCollapsed: true });
      }, { state, mobile: width === 390 });
      await preview.locator('.app-frame').screenshot({ path: `${evidence}/preview-${name}-${width}.png`, animations: 'disabled' });
    }
    await preview.close();

    const created = await page.request.post('/api/conversations', { data: { title: `执行与回顾 ${width}` } });
    expect(created.ok()).toBeTruthy();
    const { id } = await created.json();
    info.annotations.push({ type: 'exec18-conversation', description: id });
    const conversation = '/api/conversations/' + id;
    const submitted = await page.request.post(conversation + '/messages', {
      data: { content: '请先核对线上配置，再对照灰度记录。', request_key: crypto.randomUUID() },
    });
    expect(submitted.ok()).toBeTruthy();
    const { id: run } = await submitted.json();
    const advance = async (phase: string) => expect((await page.request.post(`/api/__offline/exec16/${run}/${phase}`)).ok()).toBeTruthy();
    await advance('start');
    // 写入临时测试账本，禁止用路由拦截伪造占用率。
    execFileSync('/workspace/.venv/bin/python', ['tests/browser_fixture.py', id, run]);
    await advance('finish');
    const usage=await page.request.get(conversation+'/context-usage');
    expect(usage.status()).toBe(200);
    expect(await usage.json()).toMatchObject({
      percentage:18.4, cache_hit_ratio:88.4, compaction_count:1, estimated:false,
      input_tokens:18800, working_window:102400, cache_read_tokens:16620, uncached_input_tokens:2180,
    });
    await page.goto('/chat/' + id);
    await page.getByRole('button', { name: /已思考/ }).click();
    await expect(page.getByText('先核对线上配置。')).toBeVisible();
    await expect(page.getByText('服务超时参数')).toBeVisible();
    await page.getByRole('button', { name: /^读取配置/ }).click();
    await expect(page.getByText('调用入参 / 返回摘要')).toBeVisible();
    await capture(page, 'product-process', width);
    await page.getByRole('button', { name: '上下文 18.4%' }).click();
    const contextPanel = page.getByRole('dialog', { name: '上下文窗口占用' });
    await expect(contextPanel.getByText('88.4%')).toBeVisible();
    await expect(contextPanel.getByText('已压缩 1 次')).toBeVisible();
    await capture(page, 'product-context', width);
    await page.keyboard.press('Escape');
    const draftSeed = await page.request.post('/api/__offline/task-details-seed');
    expect(draftSeed.ok()).toBeTruthy();
    const { conversation_id: draftChat } = await draftSeed.json();
    await page.goto('/chat/' + draftChat);
    await expect(page.getByRole('button', { name: '直接发布' })).toBeVisible();
    const textbox = page.getByRole('textbox', { name: '发送给研发助手的消息' });
    await textbox.fill('整理这些讨论');
    await page.getByRole('button', { name: '更多设置与材料' }).click();
    await expect(page.getByRole('menuitem', { name: '研发模式' })).toBeVisible();
    await page.getByRole('menuitem', { name: '知识与学习' }).click();
    await expect(textbox).toHaveValue('整理这些讨论');
    const policy = page.getByRole('button', { name: '知识变更确认策略' });
    await expect(policy).toHaveText('需要时询问');
    await policy.click();
    await expect(page.getByRole('menuitemradio')).toHaveCount(3);
    if (width === 390) await expectPolicyMenuInViewport(page, width);
    await page.getByRole('menuitemradio', { name: /^需要时询问/ }).click();
    await expect(policy).toHaveText('需要时询问');
    await policy.click();
    await page.getByRole('menuitemradio', { name: /^本次直接保存/ }).click();
    await expect(policy).toHaveText('本次直接保存');
    await capture(page, 'product-knowledge', width);
    await page.getByRole('button', { name: '退出知识与学习' }).click();
    await page.goto('/chat/' + id);

    const research = await page.request.post(conversation + '/research-task', {
      data: { auto_run: false, operation_id: crypto.randomUUID(), goal: '初始方向：排查配置漂移' },
    });
    expect(research.ok()).toBeTruthy();
    const task = await research.json();
    const map = await page.request.post(`/api/research-tasks/${task.id}/map`, { data: {
      operation_id: crypto.randomUUID(), expected_revision_id: task.head.id, expected_control_version: task.control_version,
      operation: { action: 'save', node: { question: '灰度配置在哪里生效？', criteria: '核对部署后的参数' } },
    } });
    expect(map.ok()).toBeTruthy();
    const topic = (await map.json()).map.nodes[0];
    const change = await page.request.post(conversation + '/messages', {
      data: { content: '更新当前方向与下一步', request_key: crypto.randomUUID() },
    });
    expect(change.ok()).toBeTruthy();
    const { id: researchRun } = await change.json();
    await page.reload();
    await page.getByRole('button', { name: /^在右侧查看研发任务/ }).click();
    // 旧断言以内容视口区分横排和竖排，桌面拉宽伴生栏以保留宽屏几何验证。
    if (width === 1440) {
      const divider = page.locator('.resize-right');
      for (let i = 0; i < 7; i++) await divider.press('Shift+ArrowLeft');
    }
    const researchFrame = page.frameLocator('iframe[title^="研发工作台"]');
    const board = researchFrame.getByRole('region', { name: '实时研发态势看板' });
    await expect(board.getByText('初始方向：排查配置漂移')).toBeVisible();
    const focus = await page.request.post(`/api/__offline/exec18/research-focus/${researchRun}`, {
      data: { goal: '核对生效路径', key_decisions: '以实际配置为准', next_action: '对比灰度环境',
        current_topic_node_id: topic.id, scope: '仅覆盖灰度环境', blockers: '尚缺近 7 日灰度数据' },
    });
    expect(focus.ok()).toBeTruthy();
    expect((await focus.json()).run.status).toBe('running');
    await expect(board.getByText('以实际配置为准')).toBeVisible();
    await expect(board.getByText('待核实缺口 / 阻塞')).toBeVisible();
    await expect(board.getByText('尚缺近 7 日灰度数据')).toHaveClass(/\btext-ink\b/);
    await expect(board.getByText('尚缺近 7 日灰度数据')).not.toHaveClass(/\btext-danger\b/);
    await board.getByRole('button', { name: '查看 #1 初始引子' }).click();
    await board.getByRole('button', { name: /范围、约束与验收口径/ }).click();
    await expect(board.getByText('仅覆盖灰度环境')).toBeVisible();
    const label = await board.getByText('阶段结论与决策').boundingBox();
    const decision = await board.getByText('以实际配置为准').boundingBox();
    expect(label).not.toBeNull();
    expect(decision).not.toBeNull();
    if (width === 1440) {
      expect(decision!.x).toBeGreaterThan(label!.x);
      expect(Math.abs(decision!.y - label!.y)).toBeLessThan(8);
    } else {
      expect(decision!.y).toBeGreaterThan(label!.y);
    }
    await info.attach('research-brief-geometry', {
      body: JSON.stringify({ width, label, decision }),
      contentType: 'application/json',
    });
    await researchFrame.locator('html').evaluate(() => window.scrollTo(0, 0));
    await capture(page, 'product-research', width);
    await page.getByRole('button', { name: width === 390 ? '返回会话' : '切换右侧工作台' }).click();
    await expect(page.getByRole('button', { name: /当前议题.*灰度配置/ })).toBeVisible();
    await page.getByRole('button', { name: '更多设置与材料' }).click();
    await page.getByRole('menuitem', { name: '知识与学习' }).click();
    await expect(page.getByRole('button', { name: /^在右侧查看研发任务/ })).toBeVisible();
    await page.getByRole('button', { name: '知识变更确认策略' }).click();
    if (width === 390) {
      const bounds = await expectPolicyMenuInViewport(page, width);
      await info.attach('learning-policy-geometry', {
        body: JSON.stringify({ width, bounds }),
        contentType: 'application/json',
      });
      await capture(page, 'product-research-learning-policy', width);
    }
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '退出知识与学习' }).click();

    const beforeMap = (await (await page.request.get(`/api/research-tasks/${task.id}`)).json()).head;
    const removal = await page.request.post(`/api/research-tasks/${task.id}/map`, { data: {
      operation_id: crypto.randomUUID(), expected_revision_id: beforeMap.id, expected_control_version: task.control_version,
      operation: { action: 'remove', node_id: topic.id },
    } });
    expect(removal.ok()).toBeTruthy();
    await expect(page.getByRole('button', { name: /当前议题.*灰度配置/ })).toHaveCount(0);

    const cancel = page.waitForResponse((response) => response.request().method() === 'POST'
      && response.url().endsWith(`/api/runs/${researchRun}/cancel`));
    await openConversationActions(page, id);
    await page.getByRole('menuitem', { name: '永久删除' }).click();
    const dialog = page.getByRole('dialog', { name: '删除会话' });
    await expect(dialog.getByRole('button', { name: '停止并删除' })).toBeEnabled();
    await capture(page, 'product-delete-running', width);
    await dialog.getByRole('button', { name: '停止并删除' }).click();
    expect((await cancel).ok()).toBeTruthy();
    expect((await page.request.post(`/api/__offline/exec16-cleanup/${id}`)).ok()).toBeTruthy();
    await expect(page).toHaveURL((url) => url.pathname === '/');
    expect((await page.request.get(conversation + '/messages')).status()).toBe(404);

    const learningChat = await (await page.request.post('/api/conversations', { data: {} })).json();
    const taskTitle = `对话中梳理事务 ${width}`;
    const learningTask = await page.request.post('/api/learning-tasks', { data: {
      conversation_id: learningChat.id, request_key: crypto.randomUUID(), title: taskTitle, goal: '核对事务隔离用法',
    } });
    expect(learningTask.status()).toBe(201);
    const learningTaskId = (await learningTask.json()).id;
    const globalProfile = await (await page.request.get('/api/learning-profiles')).json();
    await page.goto('/learning');
    const card = page.locator('section').filter({ has: page.getByRole('heading', { name: taskTitle }) });
    await expect(card.getByRole('link', { name: '查看详情' })).toBeVisible();
    await capture(page, 'product-learning', width);
    await card.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('button', { name: '确认删除任务' }).click();
    await expect(card).toHaveCount(0);
    expect((await page.request.get(`/api/learning-tasks/${learningTaskId}`)).status()).toBe(404);
    expect((await page.request.get(`/api/conversations/${learningChat.id}/messages`)).status()).toBe(200);
    expect((await (await page.request.get('/api/learning-profiles')).json()).id).toBe(globalProfile.id);
    await page.getByRole('button', { name: '在对话中新建学习' }).click();
    await expect(page.getByRole('region', { name: '知识与学习' })).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname === '/' && !url.searchParams.has('mode'));
  });
}

test('a live research revision follows the matching branch and clears deferred and resolved focus', async ({ request }, info) => {
  test.setTimeout(75_000);
  const conversation = await (await request.post('/api/conversations', { data: {} })).json();
  info.annotations.push({ type: 'exec18-conversation', description: conversation.id });
  const task = await (await request.post(`/api/conversations/${conversation.id}/research-task`, {
    data: { auto_run: false, operation_id: crypto.randomUUID(), goal: '初始范围' },
  })).json();
  const research = '/api/research-tasks/' + task.id;
  const map = await request.post(research + '/map', { data: {
    operation_id: crypto.randomUUID(), expected_revision_id: task.head.id, expected_control_version: task.control_version,
    operation: { action: 'save', node: { question: '核对连接池容量', criteria: '测量等待时长', required: false } },
  } });
  expect(map.ok()).toBeTruthy();
  const mapped = (await map.json()).task;
  const fixedMap = await (await request.get(research + '/map')).json();
  const node = fixedMap.nodes[0];
  const submitted=await request.post('/api/conversations/'+conversation.id+'/messages',{data:{
    request_key:crypto.randomUUID(),content:'请核对应用连接池范围',
  }});
  expect(submitted.status()).toBe(202);
  const focusRun=await submitted.json();
  const revision = await request.post(`/api/__offline/exec18/research-focus/${focusRun.id}`, { data: {
    current_topic_node_id: node.id, scope: '先核对应用连接池',
  } });
  expect(revision.ok()).toBeTruthy();
  const updated = await revision.json();
  expect(updated.run.status).toBe('running');
  const latest = await (await request.get(research)).json();
  expect(latest.head.id).toBe(updated.focus.revision_id);
  expect(latest.head.branch_id).toBe(mapped.head.branch_id);
  expect(updated.run.budgets).toMatchObject({model_requests:100,tool_calls:240,searches:40,active_seconds:3600});
  expect((await request.post(`/api/runs/${focusRun.id}/cancel`, { data: {} })).ok()).toBeTruthy();
  expect((await request.post(`/api/__offline/exec16-cleanup/${conversation.id}`)).ok()).toBeTruthy();
  const now = await (await request.get(research)).json();
  expect(node.evidence).toEqual([]);
  const nodeInput = { id: node.id, question: node.question, criteria: node.criteria, required: node.required };
  const deferred = await request.post(research + '/map', { data: {
    operation_id: crypto.randomUUID(), expected_revision_id: now.head.id, expected_control_version: now.control_version,
    operation: { action: 'save', node: { ...nodeInput, status: 'deferred', reason: '等待日志提供' } },
  } });
  expect(deferred.ok()).toBeTruthy();
  const suspendedTopic = (await deferred.json()).task;
  expect(suspendedTopic.current_topic).toBeNull();

  const reopened = await request.post(research + '/map', { data: {
    operation_id: crypto.randomUUID(), expected_revision_id: suspendedTopic.head.id,
    expected_control_version: suspendedTopic.control_version,
    operation: { action: 'save', node: { ...nodeInput, status: 'open' } },
  } });
  expect(reopened.ok()).toBeTruthy();
  const talk = async (content: string) => {
    const response = await request.post(`/api/conversations/${conversation.id}/messages`, { data: {
      content, request_key: crypto.randomUUID(),
    } });
    expect(response.status()).toBe(202);
    return (await response.json()).id as string;
  };
  const refocus = await talk('再次核对连接池容量');
  const focused = await request.post(`/api/__offline/exec18/research-focus/${refocus}`, { data: { current_topic_node_id: node.id } });
  expect(focused.ok()).toBeTruthy();
  expect((await (await request.get(research)).json()).current_topic.id).toBe(node.id);
  expect((await request.post(`/api/__offline/exec16-cleanup/${conversation.id}`)).ok()).toBeTruthy();

  const confirm = await talk('阅读固定压测材料并提交行动计划');
  const run = await request.post(`/api/__offline/research-delivery/${confirm}?with_evidence=true&map_node_id=${node.id}`);
  expect(run.ok()).toBeTruthy();
  expect((await run.json()).outcome.kind).toBe('research_delivery');
  expect((await (await request.get(research + '/map')).json()).nodes[0].status).toBe('resolved');
  expect((await (await request.get(research)).json()).current_topic).toBeNull();
});
