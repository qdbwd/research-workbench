import { chooseSelect } from './choose-select';
import { expect, test, type Page } from '@playwright/test';

async function openCreate(page: Page) {
  await page.getByRole('button', { name: '新增记忆', exact: true }).click();
  return page.getByRole('dialog', { name: '新增长期记忆' });
}
const screenshotRoot = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/memory';

test('optional memory categories support manual management and retain text after category removal', async ({
  page,
}) => {
  await page.request.post('/api/__offline/memory-classifier/disabled');
  await page.goto('/preferences');
  const form = await openCreate(page);
  const entry = form.getByLabel('记忆内容');
  await expect(form.getByLabel('展示类别（留空可自动分类）')).toHaveText('留空 · 自动分类');
  await entry.fill('我希望示例先说明 Python 输入和输出');
  const creation = page.waitForResponse(
    (r) => r.url().endsWith('/api/memories') && r.request().method() === 'POST',
  );
  await form.getByRole('button', { name: '保存新增', exact: true }).click();
  const original = await (await creation).json();
  const card = page.locator('article').filter({ has: page.getByText(original.content, { exact: true }) });
  await expect(card.getByText('未分类', { exact: true })).toBeVisible();
  await expect(card.getByText(/模型调用已关闭，原文已保存/)).toBeVisible();
  await page.getByRole('button', { name: '管理类别', exact: true }).click();
  const manager = page.getByRole('dialog', { name: '管理记忆类别', exact: true });
  await manager.getByLabel('新类别名称').fill('代码讲解');
  await manager.getByRole('button', { name: '新增类别', exact: true }).click();
  await expect(manager.getByLabel('类别名称 代码讲解', { exact: true })).toBeVisible();
  await page.screenshot({ path: screenshotRoot + '/categories-desktop.png' });
  await manager.getByRole('button', { name: '关闭管理记忆类别', exact: true }).click();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await chooseSelect(card.getByLabel('展示类别'), { label: '代码讲解' });
  await card.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(card.getByText('代码讲解', { exact: true })).toBeVisible();
  await page.reload();
  await expect(card.getByText(original.content, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '管理类别', exact: true }).click();
  const category = manager
    .locator('form')
    .filter({ has: page.getByLabel('类别名称 代码讲解', { exact: true }) });
  await category.getByLabel('类别名称 代码讲解', { exact: true }).fill('技术讲解');
  await category.getByRole('button', { name: '保存名称', exact: true }).click();
  const renamed = manager
    .locator('form')
    .filter({ has: page.getByLabel('类别名称 技术讲解', { exact: true }) });
  await expect(renamed.getByText('1 条记忆')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: screenshotRoot + '/categories-mobile.png' });
  await renamed.getByRole('button', { name: '删除类别', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除类别“技术讲解”？', exact: true });
  await expect(confirm.getByText(/1 条记忆将移到“未分类”/)).toBeVisible();
  await confirm.getByRole('button', { name: '删除类别并保留记忆', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(manager.getByLabel('类别名称 技术讲解', { exact: true })).toHaveCount(0);
  await manager.getByRole('button', { name: '关闭管理记忆类别', exact: true }).click();
  await expect(card.getByText(original.content, { exact: true })).toBeVisible();
  await expect(card.getByText('未分类', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '来源与修订', exact: true }).click();
  await expect(card.getByText(new RegExp(`修订 r1 · 已生效 · ${original.content}`))).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: screenshotRoot + '/memory-mobile.png',
    fullPage: true,
  });
});

test('background classification updates automatically, preserves drafts and offers an explicit retry after failure', async ({
  page,
}) => {
  await page.request.post('/api/__offline/memory-classifier/invalid');
  try {
    await page.goto('/preferences');
    const dialog = await openCreate(page);
    await dialog.getByLabel('记忆内容').fill('我正在学习 TypeScript 和 Python 的差异');
    const creation = page.waitForResponse(
      (r) => r.url().endsWith('/api/memories') && r.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: '保存新增', exact: true }).click();
    const original = await (await creation).json();
    const card = page.locator('article').filter({ has: page.getByText(original.content, { exact: true }) });
    const field = card.getByRole('textbox', { name: '记忆正文 ' + original.id, exact: true });
    await expect(card.getByRole('status')).toContainText('原文已保存，正在等待自动分类结果…');
    const failed = await page.request.post(
      `/api/__offline/memory-worker/${original.classification.run_id}`,
    );
    expect((await failed.json()).status).toBe('failed');
    await expect(card.getByText('分类结果无效，原文已保存。')).toBeVisible({ timeout: 10000 });
    await page.request.post('/api/__offline/memory-classifier/success');
    const retry = page.waitForResponse((r) =>
      r.url().endsWith(`/api/memories/${original.id}/classify`),
    );
    await card.getByRole('button', { name: '重新分类', exact: true }).click();
    const pending = await (await retry).json();
    await card.getByRole('button', { name: '编辑', exact: true }).click();
    await field.fill('我正在写尚未保存的本地修改');
    const applied = await page.request.post(
      `/api/__offline/memory-worker/${pending.classification.run_id}`,
    );
    expect((await applied.json()).status).toBe('completed');
    await expect(card.getByText('编程学习', { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await expect(field).toHaveValue('我正在写尚未保存的本地修改');
    await expect(card.getByText(/服务器已有新修订/)).toBeVisible();
    await card.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(card.getByText(/修订已变化，请刷新后再操作/, { exact: false })).toBeVisible();
    await card.getByRole('button', { name: '放弃本地修改并重新加载', exact: true }).click();
    await expect(field).toHaveValue(original.content);
    await expect(card.getByLabel('展示类别')).toHaveAttribute('data-value',
      (await applied.json()).outcome.category_id,
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: screenshotRoot + '/classification-desktop.png',
      fullPage: true,
    });
    await page.reload();
    await expect(card.getByText('编程学习', { exact: true })).toBeVisible();
  } finally {
    await page.request.post('/api/__offline/memory-classifier/disabled');
  }
});

test('a queued memory classification can pause and continue through the shared task controls', async ({
  page,
}) => {
  await page.request.post('/api/__offline/memory-classifier/success');
  try {
    await page.goto('/preferences');
    const dialog = await openCreate(page);
    await dialog.getByLabel('记忆内容').fill('我正在学习任务生命周期');
    const creation = page.waitForResponse(
      (r) => r.url().endsWith('/api/memories') && r.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: '保存新增', exact: true }).click();
    const memory = await (await creation).json();
    const card = page.locator('article').filter({ has: page.getByText(memory.content, { exact: true }) });
    await card.getByRole('link', { name: /查看分类任务/ }).click();
    await page.getByRole('button', { name: '暂停任务', exact: true }).click();
    await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible();
    await page.goto('/preferences');
    await card.getByRole('link', { name: /分类已暂停，查看任务/ }).click();
    const resumed = page.waitForResponse((r) =>
      r.url().endsWith(`/api/runs/${memory.classification.run_id}/resume`),
    );
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    expect((await resumed).status()).toBe(202);
    const finished = await page.request.post(
      `/api/__offline/memory-worker/${memory.classification.run_id}`,
    );
    expect((await finished.json()).status).toBe('completed');
    await page.goto('/preferences');
    await expect(card.getByText('编程学习', { exact: true })).toBeVisible();
    await expect(card.getByText(memory.content, { exact: true })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: screenshotRoot + '/memory-desktop.png' });
  } finally {
    await page.request.post('/api/__offline/memory-classifier/disabled');
  }
});
