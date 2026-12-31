import { expect, test, type Page } from '@playwright/test';

async function capture(page: Page, name: string, width: number) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `/workspace/artifacts/verification/current/screenshots/${name}-${width}.png`,
    animations: 'disabled' });
}

test('EXEC-61 归档操作、材料确认、运行记录至系统清理及命令规则', async ({ page, request }) => {
  test.setTimeout(150000);
  const errors: string[] = [];
  const writes: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/retry$|\/deletion$|execution-rules\//.test(req.url())) writes.push(req.url());
  });
  const title = '季度压测与索引切换复盘';
  const chat = await (await request.post('/api/conversations', { data: { title } })).json();
  expect((await request.patch('/api/conversations/' + chat.id, { data: { archived: true } })).ok()).toBe(true);
  const seed = await (await request.post('/api/__offline/asset-seed')).json();
  const activity = await (await request.post('/api/__offline/application-activity-seed?background_failures=true')).json();
  try {
    const target = page.getByRole('button', { name: '删除材料 ' + seed.source.title });
    const dialog = page.getByRole('dialog', { name: '删除材料', exact: true });
    const card = page.getByRole('region', { name: '后台清理异常' });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
      await page.goto('/sources');
      await expect(target).toBeVisible();
      if (width === 390) await page.getByRole('button', { name: '最近对话', exact: true }).click();
      await page.getByRole('button', { name: /^已归档/ }).click();
      const row = page.getByRole('region', { name: '已归档会话' }).getByRole('group', { name: title });
      await row.scrollIntoViewIfNeeded();
      if (width === 1440) await row.hover();
      const restore = row.getByRole('button', { name: '恢复会话' });
      await expect(restore).toBeVisible();
      await expect(restore).toHaveCSS('width', width === 390 ? '36px' : '20px');
      await capture(page, 'archived', width);
      await row.getByRole('button', { name: '会话“' + title + '”的选项' }).click();
      await expect(page.getByRole('menuitem', { name: '永久删除' })).toBeVisible();
      await page.keyboard.press('Escape');
      if (width === 390) await page.getByRole('button', { name: '关闭最近对话' }).click();
      await page.mouse.move(0, 0);
      await target.scrollIntoViewIfNeeded();
      await expect(target).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
      await expect(target).toHaveCSS('color', 'rgb(107, 114, 128)');
      await expect(target).toHaveCSS('min-height', width === 390 ? '36px' : '32px');
      await capture(page, 'sources', width);
      await target.hover();
      await expect(target).toHaveCSS('color', 'rgb(160, 62, 54)');
      await target.click();
      const confirm = dialog.getByRole('button', { name: '确认删除材料' });
      await expect(confirm).toBeEnabled();
      await expect(confirm).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(confirm).toHaveCSS('border-color', 'rgb(245, 194, 192)');
      await expect(dialog.getByText('重新核对')).toHaveCount(0);
      await capture(page, 'asset-dialog', width);
      await dialog.getByRole('button', { name: '取消' }).click();
      await expect(target).toBeFocused();
      await page.goto('/runs?view=attention');
      await expect(page.getByRole('button', { name: '清理旧记录' })).toBeVisible();
      await expect(page.getByRole('article').first()).toBeVisible();
      await expect(page.getByRole('button', { name: /删除运行：/ })).toHaveCount(0);
      const link = page.locator('a[href^="/system?deletion="]').first();
      await expect(link).toBeVisible();
      await capture(page, 'exec61-runs', width);
      await link.click();
      await expect(card).toContainText(activity.token);
      await expect(page.locator('[aria-label="总体状态"] + [aria-label="后台清理异常"]')).toHaveCount(1);
      await expect(page.getByRole('tab', {name:/运行与模型健康/,selected:true})).toContainText(/\d+/);
      await expect(page.getByRole('tab',{name:/备份与恢复/})).toBeVisible();
      await expect(card).not.toContainText('/api/');
      await expect(page.getByText('有会话的后台清理未完成。')).toHaveCount(0);
      await card.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await capture(page, 'system', width);
      expect(writes).toEqual([]);
    }
    const retry = page.waitForResponse(r => r.url().endsWith('/deletion/retry') && r.request().method() === 'POST');
    await card.getByRole('button', { name: '重试清理' }).click();
    expect((await retry).status()).toBe(202);
    await expect(card).toHaveCount(0);
    await expect(page).toHaveURL('/system');
    expect(writes).toHaveLength(1);

    await page.goto('/sources');
    await target.click();
    const accepted = page.waitForResponse(r => r.url().endsWith('/source/' + seed.source.id + '/deletion'));
    await dialog.getByRole('button', { name: '确认删除材料' }).click();
    const response = await accepted;
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON().expected_version).toMatch(/^[a-f0-9]{64}$/);
    await expect(target).toHaveCount(0);
    await page.goto('/tools#execution-rules');
    await page.getByRole('button', { name: '保存命令规则' }).click();
    const rule = page.getByRole('article').filter({ hasText: 'git status' });
    await rule.getByRole('button', { name: '删除规则' }).click();
    const guard = page.getByRole('region', { name: '删除命令规则？' });
    await expect(guard).toContainText('默认行为');
    await capture(page, 'rule-dialog', 390);
    await page.setViewportSize({ width: 1440, height: 960 });
    await capture(page, 'rule-dialog', 1440);
    expect(writes).toHaveLength(2);
    const deleted = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('expected_revision='));
    await guard.getByRole('button', { name: '确认删除规则' }).click();
    expect((await deleted).status()).toBe(204);
    await expect(rule).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    // 撤销本例的四个阻塞任务，后续用例须从无人工待办的状态开始。
    const cleared = await request.delete('/api/__offline/application-activity-seed/' + activity.token);
    expect(cleared.ok()).toBe(true);
  }
});

test('EXEC-61 桌面键盘打开归档行菜单后保留选项按钮及其焦点', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const title = '归档行键盘焦点回归';
  const created = await request.post('/api/conversations', { data: { title } });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  expect((await request.patch('/api/conversations/' + id, { data: { archived: true } })).ok()).toBe(true);
  await page.goto('/sources');
  await page.getByRole('button', { name: /^已归档/ }).click();
  const row = page.getByRole('region', { name: '已归档会话' }).getByRole('group', { name: title });
  await row.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  // 先聚焦行内链接显露键盘操作区，不用悬停令隐藏的按钮变为可见。
  await row.getByRole('link', { name: title }).focus();
  const moreButton = row.getByRole('button', { name: '会话“' + title + '”的选项' });
  await moreButton.focus();
  await expect(moreButton).toBeFocused();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: '会话选项' });
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await expect.soft(moreButton).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(moreButton).toBeFocused();
});
