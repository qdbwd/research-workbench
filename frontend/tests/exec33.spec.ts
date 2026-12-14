import { expect, test, type Page, type APIResponse } from '@playwright/test';

async function value(response: APIResponse) {
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function capture(page: Page, name: string, width: number) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 980 });
  await page.screenshot({ path: '../artifacts/verification/current/screenshots/' + name + '-' + width + '.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy();
}

test('默认模板、分支提示词、已验收任务重新结案', async ({ page, request }) => {
  test.setTimeout(100000);
  await page.goto('/research');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('默认阶段提示词').click();
  await button('恢复全部内置默认').click();
  await page.getByLabel('默认提示词正文').fill('先梳理研究目标与验收标准');
  await button('保存全局默认').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const conv = await value(await request.post('/api/conversations', { data: { title: '研发结案' } }));
  const start = '/api/conversations/' + conv.id;
  const task = await value(await request.post(start + '/research-task', {
    data: { auto_run: false, goal: '核对研发结果', operation_id: 'exec33-create' },
  }));
  const path = '/api/research-tasks/' + task.id;
  await page.goto('/research/' + task.id);
  await button('阶段纠偏与任务偏好').click();
  await page.getByRole('button', { name: /展开完整提示词/ }).click();
  const prompt = page.getByRole('textbox', { name: '阶段提示词', exact: true });
  await expect(prompt).toHaveValue('先梳理研究目标与验收标准');
  await button('恢复当前阶段内置默认').click();
  await expect(prompt).not.toHaveValue('先梳理研究目标与验收标准');
  await prompt.fill('独立核对研发结果');
  await page.getByRole('button', { name: /③ 验证核查/ }).click();
  await page.getByRole('button', { name: /① / }).click();
  await expect(prompt).toHaveValue('独立核对研发结果');
  await page.getByLabel('同时保存为新建研发任务的全局默认').check();
  for (const width of [390, 1440]) await capture(page, 'focus', width);
  await button('保存设置').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await value(await request.get('/api/research-methods/settings'))).methods.exploration).toBe('独立核对研发结果');
  const lookup = async () => value(await request.get(path));
  expect((await lookup()).workbench.stage_prompts.exploration).toBe('独立核对研发结果');
  const run = await value(await request.post(start + '/messages', {
    data: { content: '提交研发成果', request_key: 'exec33-message' },
  }));
  await value(await request.post('/api/__offline/research-delivery/' + run.id + '?with_evidence=true'));
  const pending = await lookup();
  const delivery = pending.workbench.latest_delivery;
  await value(await request.post(path + '/deliveries/' + delivery.id + '/review', { data: {
    action: 'accept', operation_id: 'exec33-accept', expected_control_version: pending.control_version,
    source_revision_id: delivery.source_revision_id,
  } }));
  for (const action of ['cancel', 'reopen']) {
    await value(await request.post(path + '/control', { data: {
      action, operation_id: 'exec33-' + action, expected_control_version: (await lookup()).control_version,
    } }));
  }
  await page.goto('/research/' + task.id + '?tab=deliveries&delivery=' + delivery.id);
  const fork = button('基于本次验收开启新一轮研发');
  await expect(fork).toBeDisabled();
  await button('标记为已完成').click();
  await button('确认完成').click();
  await expect(fork).toBeEnabled();
  expect((await lookup()).status).toBe('completed');
  for (const width of [1440, 390]) await capture(page, 'completed', width);
});

test('删除审阅记录、从旧版编辑、知识与材料历史删除和双阅读器降级', async ({ page, request }) => {
  test.setTimeout(90000);
  const { free, owner } = await value(await request.post('/api/__offline/knowledge-deletion-seed'));
  const versions = await value(await request.post('/api/__offline/version-seed'));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('/knowledge/reviews/' + free.changeset_id);
  await button('删除').click();
  await button('确认删除').click();
  await expect(page).toHaveURL(/knowledge\/reviews$/);
  expect((await request.get('/api/changesets/' + free.changeset_id)).status()).toBe(404);
  const article = '/knowledge/' + free.id;
  const edit = async (doc: typeof free, body: string) => value(await request.post('/api/knowledge/' + doc.id + '/edits', {
    data: { base_version_id: doc.version_id, title: doc.title, request_key: 'edit-' + doc.id, body },
  }));
  await edit(free, '过渡版本');
  const middle = await value(await request.get('/api' + article));
  await page.goto(article + '?version=' + free.version_id);
  await button('基于此版本编辑').click();
  await expect(page.getByLabel('Markdown 正文')).toHaveValue(free.body);
  await expect(page.getByText(/生成新版本 V3/)).toBeVisible();
  await button('保存新版本').click();
  await expect(page).toHaveURL(new RegExp(free.id + '$'));
  const material = '/sources/' + versions[1].id + '?version=' + versions[1].version_id;
  const knowledge = article + '?version=' + middle.version_id;
  await edit(owner, '[知识旧版](' + knowledge + ')\n\n[材料旧版](' + material + ')');
  const notice = '引用的历史版本已被清理，当前为你展示最新版本 V3。';
  for (const [label, link] of [['知识旧版', knowledge], ['材料旧版', material]]) {
    await page.goto(link);
    await button('删除此版本').click();
    await button('确认删除').click();
    await expect(page).not.toHaveURL(/version=/);
    await page.goto(link);
    await expect(page.getByText(notice)).toBeVisible();
    for (const width of [390, 1440]) await capture(page, label + '-reader', width);
    await page.goto('/knowledge/' + owner.id);
    await page.getByRole('link', { name: label, exact: true }).click();
    await expect(page.getByRole('region', { name: '资料查看器' }).getByText(notice)).toBeVisible();
    for (const width of [390, 1440]) await capture(page, label + '-preview', width);
  }
});
