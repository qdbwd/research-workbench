import { expect, test, type Page } from '@playwright/test';

const inputName = '发送给研发助手的消息';

async function screenshot(page: Page, name: string, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), animations: 'disabled', fullPage: true });
}

test.afterEach(async ({ request }, testInfo) => {
  for (const { description } of testInfo.annotations.filter(({ type }) => type === 'exec16-conversation')) {
    if (description) {
      const cleaned = await request.post(`/api/__offline/exec16-cleanup/${description}`);
      expect(cleaned.ok()).toBeTruthy();
    }
  }
});

test('390px toolbar keeps the real 100% context indicator, model effort and steering on one line', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const created = await page.request.post('/api/conversations', { data: { title: '移动端上下文占用' } });
  expect(created.ok()).toBeTruthy();
  const { id } = await created.json() as { id: string };
  testInfo.annotations.push({ type: 'exec16-conversation', description: id });
  const conversation = '/api/conversations/' + id;
  const research = await page.request.post(conversation + '/research-task', {
    data: { auto_run: false, operation_id: crypto.randomUUID(), goal: '验证写入分支与移动端底栏布局' },
  });
  expect(research.ok()).toBeTruthy();
  const queued = await page.request.post(conversation + '/messages', {
    data: { content: '核对上下文占用后的底栏', request_key: crypto.randomUUID() },
  });
  expect(queued.ok()).toBeTruthy();
  const { id: run } = await queued.json() as { id: string };
  expect((await page.request.post(`/api/__offline/exec16/${run}/context`)).ok()).toBeTruthy();
  expect((await page.request.post(`/api/__offline/exec16/${run}/start`)).ok()).toBeTruthy();
  const usage = await page.request.get(conversation + '/context-usage');
  expect(usage.ok()).toBeTruthy();
  expect(await usage.json()).toMatchObject({ percentage: 100, method: 'provider_usage', estimated: false });
  await page.goto('/chat/' + id);
  await expect(page.getByRole('button', { name: /^在右侧查看研发任务/ })).toBeVisible();
  const context = page.getByRole('button', { name: '上下文 100%' });
  await expect(context).toBeVisible();
  await page.getByRole('textbox', { name: inputName }).fill('中途补充一个新的限制');
  const steer = page.getByRole('button', { name: '插话引导当前任务' });
  await expect(steer).toBeVisible();
  await expect(steer.getByText('插话', { exact: true })).toBeHidden();
  const effort = page.getByRole('button', { name: '模型与思考强度' });
  await expect(effort).toBeVisible();
  await expect(effort.getByText(/^思考·(?:关|无|低|中|高|最高)$/)).toBeVisible();
  await expect(effort.getByText(/默认·/)).toBeHidden();
  const geometry = await page.locator('.composer-toolbar').evaluate((toolbar) => {
    const bar = toolbar.getBoundingClientRect();
    const left = toolbar.querySelector('.composer-toolbar-left')!.getBoundingClientRect();
    const right = toolbar.querySelector('.composer-toolbar-right')!.getBoundingClientRect();
    return { overflow: toolbar.scrollWidth > toolbar.clientWidth + 1,
      overlap: left.right > right.left || right.right > bar.right + 1, rowDelta: Math.abs(left.top - right.top) };
  });
  expect(geometry).toMatchObject({ overflow: false, overlap: false });
  expect(geometry.rowDelta).toBeLessThan(4);
  await screenshot(page, 'context-100-toolbar', 390);
});

for (const width of [1440, 390]) {
  test(`conversation stream, steering, queue, stop and dock at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
    const errors: string[] = [];
    const historyRequests: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && /\/snapshot$|\/messages\/page$|\/runs\/page$|\/execution$|\/runtime-settings$/.test(path)) {
        historyRequests.push(path);
      }
    });
    const created = await page.request.post('/api/conversations', { data: { title: '支付网关超时排查' } });
    expect(created.ok()).toBeTruthy();
    const { id } = await created.json() as { id: string };
    testInfo.annotations.push({ type: 'exec16-conversation', description: id });
    const conversation = '/api/conversations/' + id;
    await page.goto('/chat/' + id);
    const input = page.getByRole('textbox', { name: inputName });
    async function sendText(text: string, target = conversation + '/messages') {
      await input.fill(text);
      const [response] = await Promise.all([
        page.waitForResponse((entry) => new URL(entry.url()).pathname === target && entry.request().method() !== 'GET'),
        input.press('Enter'),
      ]);
      expect(response.ok()).toBeTruthy();
      if (target === conversation + '/messages') await expect(input).toHaveValue('');
      return response.json() as Promise<{ id: string }>;
    }
    async function advance(runId: string, phase: string) {
      const result = await page.request.post(`/api/__offline/exec16/${runId}/${phase}`);
      expect(result.ok(), `${phase} (${result.status()}) ${await result.text()}`).toBeTruthy();
      return result.json();
    }
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    const { id: a } = await sendText('A：检查支付网关的超时策略');
    await expect(page.locator('[data-turn-id]').filter({ hasText: 'A：检查支付网关的超时策略' })).toHaveCount(1);
    const turns = async () => ((await (await page.request.get(conversation + '/snapshot')).json()) as {
      event_cursor: number;
      turns: { id: string; task: string; user_message: { id: string } }[];
      queue: { items: { id: string; content: string }[] };
    });
    await advance(a, 'start');
    await expect(page.getByRole('button', { name: '停止当前任务' })).toBeVisible();
    const { id: b } = await sendText('B：稍后核对重试');
    const tray = page.getByRole('region', { name: '待排队消息' });
    await expect(tray.getByText('B：稍后核对重试')).toBeVisible();
    const { id: c } = await sendText('C：之后核对容量');
    await expect(tray.getByText('C：之后核对容量')).toBeVisible();
    await input.fill('暂存草稿');
    await tray.getByRole('button', { name: '编辑排队消息' }).first().click();
    await expect(input).toHaveValue('B：稍后核对重试');
    await expect(page.getByText(/正在编辑第 1 条/)).toBeVisible();
    await sendText('B：先核对退避上限', `/api/runs/${b}/queued-message`);
    await expect(input).toHaveValue('暂存草稿');
    await expect(tray.locator('[data-queue-id]').first()).toHaveAttribute('data-queue-id', b);
    await expect(tray.getByText('B：先核对退避上限')).toBeVisible();
    await screenshot(page, 'queue-preserved', width);

    await input.fill('中途补充：只看灰度环境');
    await expect(page.getByRole('button', { name: '加入排队' })).toBeVisible();
    await expect(page.getByRole('button', { name: '插话引导当前任务' })).toBeVisible();
    const toolbar = page.locator('.composer-toolbar');
    const toolbarBounds = await toolbar.boundingBox();
    const left = await toolbar.locator('.composer-toolbar-left').boundingBox();
    const right = await toolbar.locator('.composer-toolbar-right').boundingBox();
    expect(toolbarBounds && left && right && right.x >= left.x + left.width && right.x + right.width <= toolbarBounds.x + toolbarBounds.width + 1).toBeTruthy();
    for (const [label, popover] of [
      ['更多设置与材料', '#composer-extra-options'],
      ['执行权限', '[aria-label="执行权限选项"]'],
      ['模型与思考强度', '[aria-label="模型与思考强度设置"]'],
    ] as const) {
      const trigger = page.getByRole('button', { name: label, exact: true });
      if (label === '模型与思考强度' && await trigger.count() === 0) continue;
      await trigger.click();
      const panel = page.locator(popover);
      await expect(panel).toBeVisible();
      const bounds = await panel.boundingBox();
      expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y >= 0).toBeTruthy();
      if (width === 390) {
        const composer = await page.locator('form.composer').boundingBox();
        expect(bounds && composer && Math.abs(bounds.x + bounds.width / 2 - (composer.x + composer.width / 2))).toBeLessThan(2);
      }
      await screenshot(page, label, width);
      await page.keyboard.press('Escape');
    }
    await input.press('Alt+Enter');
    const renderedTurn = page.locator(`[data-turn-id="${a}"]`);
    await expect(renderedTurn.getByText('等待当前步骤完成…')).toBeVisible();
    const reasoning = renderedTurn.getByRole('button', { name: /(?:已思考|思考中)/ }).first();
    await reasoning.click();
    const cursor = (await turns()).event_cursor;
    await advance(a, 'apply');
    await expect(renderedTurn.getByText('先给出灰度环境的摘要')).toBeVisible();
    await expect(reasoning).toHaveAttribute('aria-expanded', 'true');
    await expect(renderedTurn.getByText('等待当前步骤完成…')).toHaveCount(0);
    expect(await renderedTurn.evaluate((element) => {
      const content = element.textContent ?? '';
      return content.indexOf('已跳过') < content.indexOf('中途补充：只看灰度环境') &&
        content.indexOf('中途补充：只看灰度环境') < content.indexOf('先给出灰度环境的摘要');
    })).toBeTruthy();
    const firstReplay = await page.evaluate(async ({ url, cursor }) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch(url, { headers: { 'Last-Event-ID': String(cursor) }, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = '';
        while (!text.includes('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
        }
        return text.split('\n\n', 1)[0];
      } finally {
        window.clearTimeout(timer);
        controller.abort();
      }
    }, { url: `${conversation}/events`, cursor });
    expect(firstReplay).toMatch(new RegExp(`^id: ${cursor + 1}\\nevent: conversation\\n`));
    await screenshot(page, 'steer-timeline', width);
    expect(historyRequests.filter((path) => path.endsWith('/snapshot'))).toEqual([conversation + '/snapshot']);
    expect(historyRequests.filter((path) => !path.endsWith('/snapshot'))).toEqual([]);
    await page.reload();
    await expect(renderedTurn.getByText('先给出灰度环境的摘要')).toBeVisible();
    const [stopped] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === `/api/runs/${a}/cancel`),
      page.getByRole('button', { name: '停止当前任务' }).click(),
    ]);
    expect(stopped.ok()).toBeTruthy();
    await expect(page.getByRole('button', { name: /发送|加入排队/ })).toBeVisible();
    await advance(a, 'stop');
    await expect(renderedTurn.getByText('已停止', { exact: true })).toBeVisible();
    await expect(renderedTurn.getByText('先给出灰度环境的摘要')).toBeVisible();
    await expect(renderedTurn.getByText('此片段未计入后续对话上下文', { exact: false })).toHaveCount(0);
    await screenshot(page, 'aborted-text', width);

    await tray.getByRole('button', { name: '编辑排队消息' }).first().click();
    await input.fill('保留领取瞬间尚未提交的修改');
    await advance(b, 'start');
    await expect(page.getByText('该消息已开始执行')).toBeVisible();
    await expect(input).toHaveValue('保留领取瞬间尚未提交的修改');
    await expect(page.locator(`[data-turn-id="${b}"]`).getByText('B：先核对退避上限')).toBeVisible();
    await advance(b, 'finish');
    await expect(page.locator(`[data-turn-id="${b}"]`).getByText('已经完成核对。')).toBeVisible();
    const question = await page.request.post('/api/__offline/question/' + c);
    expect(question.ok()).toBeTruthy();
    const questionDock = page.getByRole('region', { name: '待确认问题' });
    await expect(questionDock).toBeVisible();
    await expect(input).toHaveCount(0);
    const free = questionDock.getByRole('textbox', { name: '自定义回答' });
    await free.fill('同时兼顾有经验和新手读者');
    expect(await free.evaluate((node) => getComputedStyle(node.parentElement!).flexDirection)).toBe('row');
    await screenshot(page, 'question-overlay', width);
    const [answerResponse] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname.startsWith(`/api/runs/${c}/questions/`)
        && new URL(response.url()).pathname.endsWith('/answer')),
      questionDock.getByRole('button', { name: '提交确认' }).click(),
    ]);
    expect(answerResponse.ok()).toBeTruthy();
    await expect(input).toHaveValue('保留领取瞬间尚未提交的修改');
    const answered = await page.request.post('/api/__offline/question/' + c);
    expect((await answered.json()).status).toBe('completed');

    const command = await page.request.post(conversation + '/messages', {
      data: { content: '检查本次工作区命令', request_key: crypto.randomUUID() },
    });
    expect(command.ok()).toBeTruthy();
    const cmdRun = (await command.json()).id as string;
    const approvalWait = await page.request.post('/api/__offline/execution/' + cmdRun);
    expect(approvalWait.ok()).toBeTruthy();
    expect(await approvalWait.json()).toMatchObject({ status: 'interrupted', outcome: { kind: 'waiting_approval' } });
    const approvalDock = page.getByRole('region', { name: '待批准操作' });
    await expect(approvalDock.getByRole('button')).toHaveCount(2);
    await expect(input).toHaveCount(0);
    await screenshot(page, 'approval-overlay', width);
    const [decisionResponse] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname.startsWith(`/api/runs/${cmdRun}/approvals/`)
        && new URL(response.url()).pathname.endsWith('/decision')),
      approvalDock.getByRole('button', { name: '拒绝', exact: true }).click(),
    ]);
    expect(decisionResponse.ok()).toBeTruthy();
    await expect(input).toBeVisible();
    expect((await (await page.request.post('/api/__offline/execution/' + cmdRun)).json()).status).toBe('completed');

    await renderedTurn.getByRole('button', { name: '编辑并从此重发' }).first().click();
    await renderedTurn.getByRole('textbox', { name: '编辑消息' }).fill('A 修订：从健康检查开始');
    await renderedTurn.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page).not.toHaveURL('/chat/' + id);
    const branchId = new URL(page.url()).pathname.split('/').at(-1);
    if (branchId) testInfo.annotations.push({ type: 'exec16-conversation', description: branchId });
    await expect(page.getByText('A 修订：从健康检查开始', { exact: true })).toBeVisible();
    expect((await turns()).turns[0].id).toBe(a);
    await screenshot(page, 'edited-fork', width);
    expect(errors).toEqual([]);
  });
}
