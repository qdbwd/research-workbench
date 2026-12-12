import { expect, test } from '@playwright/test';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';

for (const width of [1440, 390]) {
  test(`branch conversation, reopen and delete through the real workbench at ${width}px`, async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('response', (response) => { if (response.status() >= 400) errors.push(response.status() + ' ' + response.url()); });
    async function capture(name: string) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: screenshots + '/' + name + '-' + width + '.png' });
    }
    async function post(path: string, data: object) {
      const response = await page.request.post(path, { data });
      expect(response.ok(), await response.text()).toBeTruthy();
      return response.json();
    }
    const chat = await post('/api/conversations', { title: '初版方案' });
    const task = await post('/api/conversations/' + chat.id + '/research-task',
      { operation_id: 'begin', goal: '核对上线前的验证范围', auto_run: false });
    const base = '/api/research-tasks/' + task.id;
    const detail = '/research/' + task.id;
    const main = base + '/branches/' + task.main_branch_id;
    const newer = await post(base + '/conversation/bind', { operation_id: 'new', mode: 'new',
      expected_control_version: task.control_version, branch_id: task.main_branch_id });
    await page.goto(detail);
    await page.getByRole('button', { name: '分支会话', exact: true }).click();
    const menu = page.getByRole('menu', { name: '分支会话' });
    const activate = menu.getByRole('menuitem', { name: '设为活跃', exact: true });
    await expect(activate).toBeVisible();
    await capture('activate');
    await activate.click();
    await expect(menu.locator('a[href="/chat/' + chat.id + '"]')).toContainText('当前活跃');
    expect((await (await page.request.get(base)).json()).home_conversation_id).toBe(chat.id);
    await page.goto('/chat/' + newer.conversation.id);
    const banner = page.getByRole('complementary', { name: '研发会话归属' });
    await expect(banner).toHaveCount(1);
    const tray = page.locator('.composer-tray');
    await expect(tray.locator('aside[aria-label="研发会话归属"]')).toBeInViewport({ ratio: 1 });
    const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
    await expect(input).toBeVisible();
    expect((await banner.boundingBox())!.y + (await banner.boundingBox())!.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
    await capture('readonly');
    await banner.getByRole('button', { name: '重新设为本分支活跃会话' }).click();
    await expect(banner).toHaveCount(0);
    await expect(input).toBeEditable();
    await input.fill('核对新版本');
    const latest = await (await page.request.get(base)).json();
    expect(latest.home_conversation_id).toBe(newer.conversation.id);
    await page.getByRole('button', { name: '更多研发操作' }).click();
    await page.getByRole('menuitem', { name: '取消任务', exact: true }).click();
    await page.getByRole('button', { name: '确认取消任务' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: '更多研发操作' }).click();
    await page.getByRole('menuitem', { name: '重新打开任务' }).click();
    await page.getByRole('button', { name: '确认重新打开' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const opened = await (await page.request.get(base)).json();
    expect(opened.status).toBe('open');
    await post(base + '/control', { operation_id: 'close', expected_control_version: opened.control_version, action: 'cancel' });
    await page.goto(detail);
    const reopen = page.getByRole('button', { name: '重新打开任务' });
    await expect(reopen).toBeVisible();
    await capture('reopen');
    await reopen.click();
    await capture('reopen-dialog');
    await page.getByRole('button', { name: '确认重新打开' }).click();
    await expect(page.getByText('进行中', { exact: true }).first()).toBeVisible();
    expect((await (await page.request.get(base)).json()).status).toBe('open');
    const preview = await (await page.request.get(main + '/commit-preview')).json();
    const commit = await post(main + '/commits', { operation_id: 'save', preview_hash: preview.preview_hash });
    const fork = await post(base + '/branches', { operation_id: 'fork', source_commit_id: commit.id, name: '临时验证' });
    await page.goto(detail + '?tab=commits&branch=' + fork.id);
    const remove = page.getByRole('button', { name: '删除分支', exact: true });
    await remove.scrollIntoViewIfNeeded();
    await capture('delete');
    await remove.click();
    await expect(page.getByRole('dialog')).toContainText('临时验证');
    await capture('delete-dialog');
    await page.getByRole('button', { name: '确认删除分支' }).click();
    await expect(page).toHaveURL(new RegExp('branch=' + task.main_branch_id));
    await expect(page.getByRole('button', { name: '切换查看分支' })).toContainText('main');
    await expect(remove).toHaveCount(0);
    const remaining = (await (await page.request.get(base + '/branches')).json()).items;
    expect(remaining.map((branch: { id: string }) => branch.id)).toEqual([task.main_branch_id]);
    expect(errors).toEqual([]);
  });
}
