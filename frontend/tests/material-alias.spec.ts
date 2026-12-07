import { expect, test } from '@playwright/test';

const SHOT_DIR = process.env.KNOWLEDGEOPS_SCREENSHOT_DIR ?? '../artifacts/verification/exec20/round2';

test('过程产物可显式保存到材料库与工作区，保存后 390px 零横向溢出，已过期产物展示温和 410 空态卡片', async ({ page, request }) => {
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const seeded = await (await request.post('/api/__offline/material-alias-seed')).json();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(seeded.url);
  await expect(page.getByRole('button', { name: '保存到材料库', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存到工作区', exact: true })).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/artifact-promote-1440.png`, fullPage: false });

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `${SHOT_DIR}/artifact-promote-390.png`, fullPage: false });

  // 1) 显式保存到材料库并可跳转阅读
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '保存到材料库', exact: true }).click();
  const libLink = page.getByRole('link', { name: /已保存到材料库 · 查看材料/ });
  await expect(libLink).toBeVisible();
  await libLink.click();
  await expect(page).toHaveURL(/\/sources\/[^?]+/);
  await expect(page.getByText('完整引用正文', { exact: true })).toBeVisible();

  // 2) 回到产物详情并显式保存到工作区：校验保存后 390px 零横向溢出并重拍截图，再点击跳转可读
  await page.goto(seeded.url);
  await expect(page.getByRole('link', { name: /已保存到材料库 · 查看材料/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存到材料库', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '保存到工作区', exact: true }).click();
  const wsLink = page.getByRole('link', { name: '查看文件 →', exact: true });
  await expect(wsLink).toBeVisible();
  await expect(page.getByText(/outputs\/saved-artifacts\//)).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/artifact-promote-saved-1440.png`, fullPage: false });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `${SHOT_DIR}/artifact-promote-saved-390.png`, fullPage: false });
  await page.setViewportSize({ width: 1440, height: 900 });
  await wsLink.click();
  await expect(page).toHaveURL(/\/workspace\?path=outputs\/saved-artifacts\//);
  await expect(page.getByText(/完整引用正文/)).toBeVisible();

  // 3) PNG 截图产物仅提供「保存到工作区」，保存后可跳转查看
  await page.goto(seeded.png_url);
  await expect(page.getByRole('button', { name: '保存到材料库', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存到工作区', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存到工作区', exact: true }).click();
  await expect(page.getByRole('link', { name: '查看文件 →', exact: true })).toBeVisible();

  // 4) 已过期的未提升产物返回 410 温和空态卡片
  await page.goto(seeded.expired_url);
  await expect(page.getByText('该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区')).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/artifact-410-1440.png`, fullPage: false });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `${SHOT_DIR}/artifact-410-390.png`, fullPage: false });

  expect(errors).toEqual([]);
});
