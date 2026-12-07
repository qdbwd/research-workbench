import { expect, test } from '@playwright/test';

const SHOT_DIR = process.env.KNOWLEDGEOPS_SCREENSHOT_DIR ?? '../artifacts/verification/exec20/round2';

test('source deletion removes directly and shows gentle 404 card for deleted sources', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const seeded = await (await page.request.post('/api/__offline/asset-seed')).json();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/sources');
  await page.getByRole('button', { name: `删除材料 ${seeded.source.title}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '确认删除材料' })).toBeEnabled();
  await expect(dialog.locator('dd')).toHaveText(['1']);
  await page.screenshot({ path: `${SHOT_DIR}/asset-delete-1440.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${SHOT_DIR}/asset-delete-390.png` });
  const response = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith(`/source/${seeded.source.id}/deletion`));
  await dialog.getByRole('button', { name: '确认删除材料' }).click();
  const job = await (await response).json();
  expect((await (await page.request.post(`/api/__offline/asset-cleanup/${job.id}`)).json()).status).toBe('completed');
  expect((await page.request.get(`/api/source-versions/${seeded.source.version_id}/content`)).status()).toBe(404);

  // 即使有其他材料文字引用，手动删除也直接硬删，回访原链接展示温和 404 空态卡片
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/sources');
  await page.getByRole('button', { name: `删除材料 ${seeded.protected.title}` }).click();
  await expect(dialog.locator('dd')).toHaveText(['1']);
  const protectedResponse = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith(`/source/${seeded.protected.id}/deletion`));
  await dialog.getByRole('button', { name: '确认删除材料' }).click();
  const deletedJob = await (await protectedResponse).json();
  expect((await (await page.request.post(`/api/__offline/asset-cleanup/${deletedJob.id}`)).json()).status).toBe('completed');
  await page.goto(`/sources/${seeded.protected.id}?version=${seeded.protected.version_id}`);
  await expect(page.getByText('该文件或文档已被移动或删除')).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/deleted-source-404-1440.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${SHOT_DIR}/deleted-source-404-390.png` });
  expect(errors).toEqual([]);
});

test('delivery can be removed without deleting its working file', async ({ page }) => {
  const seeded = await (await page.request.post('/api/__offline/asset-seed')).json();
  await page.goto('/sources');
  await page.getByRole('button', { name: `删除已交付文件 ${seeded.delivery.name}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/工作区中的原工作文件另行管理/)).toBeVisible();
  const response = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith(`/delivery/${seeded.delivery.id}/deletion`));
  await dialog.getByRole('button', { name: '确认删除文件' }).click();
  const job = await (await response).json();
  expect((await (await page.request.post(`/api/__offline/asset-cleanup/${job.id}`)).json()).status).toBe('completed');
  await page.reload();
  await expect(page.getByRole('link', { name: seeded.delivery.name, exact: true })).toHaveCount(0);
  expect((await page.request.get(seeded.delivery.url)).status()).toBe(404);
  const working = await page.request.get(`/api/workspace/preview?path=${encodeURIComponent(seeded.delivery.path)}`);
  expect(working.status()).toBe(200);
  expect((await working.json()).text).toContain('# 本次交付');
});
