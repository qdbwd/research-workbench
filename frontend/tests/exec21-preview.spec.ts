import { expect, test } from '@playwright/test';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/exec21/screenshots';

test('split preview keeps file and citation tabs across resizing, retries and collapse', async ({ page, request }) => {
  const seed = await request.post('/api/__offline/chat-citation-seed?preview_files=true');
  expect(seed.ok(), await seed.text()).toBe(true);
  const { conversation_id: id } = await seed.json();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/chat/${id}`);
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await input.fill('继续核对发布参数');
  await page.getByRole('link', { name: '紧急变更规程' }).click();
  const pane = page.getByRole('region', { name: '资料查看器' });
  await expect(pane.getByText('当班负责人必须事前批准。')).toBeVisible();
  await page.getByRole('link', { name: '固定交付' }).click();
  await expect(pane.getByRole('heading', { name: '核对记录' })).toBeVisible();
  let allowRetry = false;
  await page.route('**/api/workspace/preview?*', async (route) => {
    if (allowRetry) await route.continue();
    else await route.fulfill({ status: 503, json: { detail: '暂时不可用' } });
  });
  const file = page.getByRole('link', { name: '工作区原文' });
  await file.click();
  await expect(pane.getByText('暂时不可用')).toBeVisible();
  allowRetry = true;
  await pane.getByRole('button', { name: '重试读取' }).click();
  await expect(pane.getByRole('table')).toBeVisible();
  await expect(pane.getByRole('tab')).toHaveCount(3);
  await expect(page.locator('.chat-page')).not.toHaveAttribute('inert');
  await page.screenshot({ path: `${screenshots}/split-preview-1440.png`, animations: 'disabled' });
  await pane.getByRole('tab', { name: '工作区原文' }).focus();
  await page.keyboard.press('Home');
  await expect(pane.getByText('当班负责人必须事前批准。')).toBeVisible();
  await page.keyboard.press('End');
  await expect(pane.getByRole('tab', { name: '工作区原文' })).toBeFocused();
  const toggle = page.getByRole('button', { name: '切换右侧工作台' });
  await expect(toggle).toContainText('3');
  await toggle.click();
  await expect(file).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('3');
  await toggle.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.chat-page')).toHaveAttribute('inert');
  await expect(pane.getByRole('button', { name: '返回会话' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${screenshots}/split-preview-390.png`, animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(pane).toHaveCount(0);
  await expect(file).toBeFocused();
  await expect(input).toHaveValue('继续核对发布参数');
});

for (const width of [1440, 390]) {
  test(`research starts the first turn with independent capabilities at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const created = await request.post('/api/conversations', { data: { title: '研发验收 ' + width } });
    expect(created.ok()).toBe(true);
    const { id } = await created.json();
    await page.goto(`/chat/${id}`);
    const more = page.getByRole('button', { name: '更多设置与材料' });
    await more.click();
    await page.getByRole('menuitem', { name: '知识与学习' }).click();
    await more.click();
    await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
    await page.getByRole('button', { name: '挂载知识库' }).click();
    await page.getByRole('button', { name: /一键挂载全库/ }).click();
    const composer = page.locator('.composer-box');
    await expect(composer.getByRole('button', { name: '关闭研发模式' })).toBeVisible();
    await expect(composer.getByRole('button', { name: '移除挂载 全库' })).toBeVisible();
    await expect(page.getByRole('region', { name: '知识与学习' })).toBeVisible();
    await page.getByRole('textbox', { name: '发送给研发助手的消息' }).fill('核对发布路径与回滚条件。');
    if (width === 390) {
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    await page.screenshot({ path: `${screenshots}/composer-capabilities-${width}.png`, animations: 'disabled' });
    const response = page.waitForResponse((result) => result.url().endsWith('/research-task') && result.request().method() === 'POST');
    await page.getByRole('button', { name: '开始研发' }).click();
    const started = await response;
    expect(started.status()).toBe(201);
    const task = await started.json();
    expect(task.head.number).toBe(2);
    expect(task.initial_run).toMatchObject({ kind: 'agent', status: 'queued',
      input: { rag_scope: 'all', knowledge_mode: true, publication_mode: 'ask' } });
    await expect(composer.getByRole('button', { name: '关闭研发模式' })).toHaveCount(0);
    await expect(composer.getByRole('button', { name: '移除挂载 全库' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^在右侧查看研发任务/ })).toBeVisible();
    expect((await request.post(`/api/runs/${task.initial_run_id}/cancel`, { data: {} })).ok()).toBe(true);
  });
}

test('acknowledges a completed turn in place while keeping manual unread', async ({ page, request }) => {
  const conversation = await (await request.post('/api/conversations', { data: { title: '运行回执验收' } })).json();
  const base = `/api/conversations/${conversation.id}`;
  const posted = await request.post(base + '/messages', {
    data: { content: '核对完成时的未读行为', request_key: crypto.randomUUID() },
  });
  expect(posted.ok()).toBe(true);
  const run = await posted.json();
  const activityReady = page.waitForResponse((response) => response.url().includes('/api/activity?conversation_ids=')
    && response.url().includes(conversation.id) && response.ok());
  await page.goto(`/chat/${conversation.id}`);
  await activityReady;
  await expect(page.getByText('核对完成时的未读行为', { exact: true })).toBeVisible();
  expect((await request.patch(base, { data: { manual_unread: true } })).ok()).toBe(true);
  const runFixture = `/api/__offline/exec16/${run.id}`;
  expect((await request.post(runFixture + '/start')).ok()).toBe(true);
  const read = page.waitForResponse((response) => response.url().endsWith(`/api/activity/runs/${run.id}/read`) && response.ok());
  expect((await request.post(runFixture + '/finish')).ok()).toBe(true);
  expect((await read).request().postDataJSON()).toEqual({ version: 1, preserve_manual_unread: true });
  const activity = await (await request.get('/api/activity', { params: { conversation_ids: conversation.id } })).json();
  expect(activity.conversations[conversation.id]).toMatchObject({ manual_unread: true, run_unread: false, unread: true });
});

for (const width of [1440, 390]) {
  test(`material import dialog removes conversation association copy at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const created = await request.post('/api/conversations', { data: { title: '导入弹窗验收 ' + width } });
    expect(created.ok()).toBe(true);
    const { id } = await created.json();
    await page.goto(`/chat/${id}`);
    await page.getByRole('button', { name: '更多设置与材料', exact: true }).click();
    await page.getByRole('menuitem', { name: '文件和文件夹' }).click();
    await page.getByRole('button', { name: '导入材料', exact: true }).click();
    const importer = page.getByRole('dialog', { name: '导入材料', exact: true });
    await importer.getByRole('button', { name: '粘贴文本', exact: true }).click();
    await expect(importer.getByRole('button', { name: '保存到材料库', exact: true })).toBeVisible();
    await expect(importer.getByText(/关联到本[次会]话|绑定到当前会话|保存并关联/)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `${screenshots}/import-dialog-${width}.png`, animations: 'disabled' });
  });
}
