import { expect, test, type APIResponse, type Page } from '@playwright/test';

const output = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';

async function json(response: Pick<APIResponse, 'ok' | 'text' | 'json'>) {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

function faults(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  return errors;
}

async function shot(page: Page, name: string, width: number) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(width + 1);
  await page.screenshot({ path: output + '/exec36-' + name + '-' + width + '.png', animations: 'disabled' });
}

test('E1: knowledge list opens a real archive review and the centered file picker stays accessible', async ({ page, request }) => {
  test.setTimeout(90000);
  const errors = faults(page);
  const { article } = await json(await request.post('/api/__offline/object-links'));
  await page.goto('/knowledge');
  const name = '归档文章：支付网关容量评审';
  const archive = page.getByRole('button', { name, exact: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await archive.scrollIntoViewIfNeeded();
    await expect(archive).toBeEnabled();
    await shot(page, 'knowledge', width);
  }
  const command = page.waitForResponse(response =>
    response.url().endsWith('/api/knowledge/' + article + '/actions') && response.request().method() === 'POST',
  );
  await archive.click();
  const created = await command;
  expect(created.request().postDataJSON()).toMatchObject({ action: 'archive', restore_version_id: null });
  const review = await json(created);
  await expect(page).toHaveURL('/knowledge/reviews/' + review.id);
  await expect(page.getByRole('button', { name: '确认并发布' })).toBeVisible();
  const unchanged = await json(await request.get('/api/knowledge/' + article));
  expect(unchanged.archived).toBe(false);
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  await expect(page.getByText('选择本地文件', { exact: true })).toBeVisible();
  await expect(page.getByLabel('上传材料文件')).toHaveAttribute('accept', '.md,.txt,.pdf,.docx,.pptx,.xlsx');
  expect(errors).toEqual([]);
});

test('E1: real run output stays in one row and inline object icons preserve preview behavior', async ({ page, request }) => {
  test.setTimeout(90000);
  const errors = faults(page);
  const seeded = await json(await request.post('/api/__offline/task-details-seed'));
  await page.goto('/chat/' + seeded.conversation_id);
  const card = page.getByRole('region', { name: '本次产出与变更' });
  const summary = card.locator('span.truncate[title]');
  const open = card.getByRole('button', { name: '展开', exact: true });
  const label = card.getByRole('button', { name: '本次产出与变更' });
  await expect(summary).toHaveAttribute('title', /知识草稿.*交付文件/);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await card.scrollIntoViewIfNeeded();
    await expect(open).toBeVisible();
    const left = await label.boundingBox();
    const right = await open.boundingBox();
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    expect(Math.abs(left!.y - right!.y)).toBeLessThanOrEqual(2);
    await shot(page, 'outputs', width);
  }
  await open.click();
  await expect(card.getByText('独立保留的笔记草稿', { exact: true })).toBeVisible();
  const objects = await json(await request.post('/api/__offline/object-links'));
  await page.goto('/chat/' + objects.chat);
  for (const [name, icon] of [
    ['配置依据', 'file-text'], ['知识文章', 'book-open'], ['网页快照', 'globe'],
  ]) {
    await expect(page.getByRole('link', { name, exact: true })
      .locator('svg.inline-obj-icon.lucide-' + icon)).toHaveAttribute('aria-hidden', 'true');
  }
  await page.getByRole('link', { name: '网页快照', exact: true }).click();
  const reader = page.getByRole('region', { name: '资料查看器' });
  await expect(reader.getByText('网页快照正文')).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await shot(page, 'references', width);
  }
  expect(errors).toEqual([]);
});

test('E1: closed task archives and deletes its non-main writing branch through real routes', async ({ page, request }) => {
  test.setTimeout(90000);
  const errors = faults(page);
  const chat = await json(await request.post('/api/conversations', { data: { title: 'EXEC-36 分支收口' } }));
  const source = await json(await request.post('/api/sources/text', {
    data: { title: '终态检查依据', content: '先固定初始资料，再关闭本轮。' },
  }));
  const task = await json(await request.post('/api/conversations/' + chat.id + '/research-task', {
    data: { auto_run: false, operation_id: 'exec36-start', goal: '核对终态写入分支回切', source_ids: [source.id] },
  }));
  const api = '/api/research-tasks/' + task.id;
  const main = api + '/branches/' + task.main_branch_id;
  const preview = await json(await request.get(main + '/commit-preview'));
  const fixed = await json(await request.post(main + '/commits', {
    data: { operation_id: 'exec36-freeze', preview_hash: preview.preview_hash, message: '固定起始资料' },
  }));
  const branch = await json(await request.post(api + '/commits/' + fixed.id + '/fork', {
    data: { operation_id: 'exec36-fork', name: '待清理分支', conversation_mode: 'clean' },
  }));
  const writing = await json(await request.get(api));
  expect(writing.write_branch_name).toBe('待清理分支');
  const closed = await json(await request.post(api + '/control', {
    data: { operation_id: 'exec36-cancel', action: 'cancel', expected_control_version: writing.control_version },
  }));
  expect(closed.status).toBe('closed');
  await page.goto('/research/' + task.id);
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
  const toggle = page.getByRole('button', { name: '切换查看分支' });
  async function viewBranch() {
    if (!(await toggle.innerText()).includes('待清理分支')) {
      await toggle.click();
      await page.getByRole('menuitemradio', { name: /待清理分支/ }).click();
    }
    await expect(toggle).toHaveText(/待清理分支/);
  }
  await viewBranch();
  await page.getByRole('button', { name: '归档此分支', exact: true }).click();
  const archive = page.getByRole('dialog', { name: '归档研发分支' });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await expect(archive.getByRole('button', { name: '确认归档' })).toBeVisible();
    await shot(page, 'branch', width);
  }
  await archive.getByRole('button', { name: '确认归档' }).click();
  await expect(archive).toHaveCount(0);
  const back = await json(await request.get(api));
  expect(back.write_branch_name).toBe('main');
  expect(back.home_conversation_id).toBe(chat.id);
  await viewBranch();
  await page.getByRole('button', { name: '删除分支', exact: true }).click();
  const remove = page.getByRole('dialog', { name: '删除分支？' });
  const removed = page.waitForResponse(response => response.url().endsWith(api + '/branches/' + branch.id + '/delete')
    && response.request().method() === 'POST', { timeout: 10000 });
  await remove.getByRole('button', { name: '确认删除分支' }).click();
  expect((await removed).ok()).toBe(true);
  await expect(remove).toHaveCount(0);
  const remaining = await json(await request.get(api + '/branches'));
  expect(remaining.items.map((item: { name: string }) => item.name)).toEqual(['main']);
  expect(errors).toEqual([]);
});
