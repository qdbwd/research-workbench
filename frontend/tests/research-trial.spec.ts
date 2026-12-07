import { expect, test } from '@playwright/test';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification';

test('opens cross-lane citations from a conversation seeded by the retained trial API', async ({ page }, info) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?draft=new');
  const libraryBefore = await (await page.request.get('/api/sources')).json();
  const knowledgeBefore = await (await page.request.get('/api/knowledge')).json();
  await expect(page.getByRole('region', { name: '研发试用' })).toHaveCount(0);
  const catalog = await (await page.request.get('/api/research-trial')).json();
  const created = await page.request.post('/api/conversations', {
    data: { title: '试用问答', request_key: 'browser-trial-answer', trial_case: catalog.key },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.goto(`/chat/${id}`);
  await expect(page.getByText(`试用资料 · ${catalog.title}`)).toBeVisible();
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  const prompt = catalog.prompts.find((item: { id: string }) => item.id === 'answer');
  await input.fill(`${prompt.text}\n请核对版本。`);
  await page.screenshot({ path: screenshots + '/trial-question-desktop.png' });

  const queued = page.waitForResponse((response) => response.request().method() === 'POST'
    && /\/api\/conversations\/[^/]+\/messages$/.test(response.url()));
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const accepted = await queued;
  expect(accepted.status()).toBe(202);
  const run = await accepted.json();
  await expect(page).toHaveURL(`/chat/${run.conversation_id}`);
  expect(await (await page.request.get('/api/sources')).json()).toEqual(libraryBefore);
  expect(await (await page.request.get('/api/knowledge')).json()).toEqual(knowledgeBefore);

  const result = await page.request.post(`/api/__offline/research-trial/run/${run.id}`);
  const answer = await result.json();
  expect(answer.status, JSON.stringify(answer)).toBe('completed');
  expect(answer.outcome.reference_citations).toHaveLength(2);
  await page.getByRole('link', { name: '生产紧急变更规程', exact: true }).click();
  const viewer = page.getByRole('region', { name: '资料查看器' });
  await expect(viewer.getByText('版本 2', { exact: false })).toBeVisible();
  await expect(viewer.locator('mark')).toContainText('当班负责人事前批准');
  await page.getByRole('link', { name: '值班操作手册', exact: true }).click();
  await expect(viewer.locator('mark')).toContainText('错误率');
  await page.screenshot({ path: info.outputPath('trial-answer-desktop.png') });
});

test('starts research on a fresh copy and fixes the trial materials in its brief', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const catalog = await (await page.request.get('/api/research-trial')).json();
  const created = await page.request.post('/api/conversations', {
    data: { title: '试用研发', request_key: 'browser-trial-research', trial_case: catalog.key },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.goto(`/chat/${id}`);
  await page.getByRole('button', { name: '更多设置与材料' }).click();
  await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
  const prompt = catalog.prompts.find((item: { mode: string }) => item.mode === 'research');
  await page.getByRole('textbox', { name: '发送给研发助手的消息' }).fill(prompt.text);
  await page.screenshot({ path: info.outputPath('trial-start-narrow.png') });
  const started = page.waitForResponse((response) => response.request().method() === 'POST'
    && /\/api\/conversations\/[^/]+\/research-task$/.test(response.url()));
  await page.getByRole('button', { name: '开始研发', exact: true }).click();
  const response = await started;
  expect(response.status()).toBe(201);
  const task = await response.json();
  expect(task.initial_run).toMatchObject({ kind: 'agent', status: 'queued' });
  expect(task.head.state.material_refs.map((material: { title: string }) => material.title).sort()).toEqual([
    '值班操作手册', '服务探针说明', '试点前故障复盘', '试点问答失败记录',
  ].sort());
  await expect(page).toHaveURL(`/chat/${task.home_conversation_id}`);
  await page.getByRole('button', { name: '查看研发简报' }).click();
  await expect(page.getByRole('tabpanel', { name: '研发任务' })).toContainText('比较改进方案');
  expect((await page.request.post(`/api/runs/${task.initial_run_id}/cancel`, { data: {} })).ok()).toBe(true);
});
