import { expect, test, type Page } from '@playwright/test';

const root =
  process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';
async function shot(page: Page, name: string) {
  const width = page.viewportSize()!.width;
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(width);
  if (width === 390) {
    const controls = page.locator(
      'main [role=tab]:visible,dialog[open] button:visible,dialog[open] a.button:visible,' +
        'main .page-title button[aria-expanded]:visible,main #download-policy button:visible,' +
        'main nav[aria-label="任务分类"] button:visible,main button[aria-haspopup="menu"]:visible',
    );
    expect(
      await controls.evaluateAll((nodes) =>
        nodes.filter((n) => n.getBoundingClientRect().height < 36).map((n) => n.textContent),
      ),
    ).toEqual([]);
  }
  await page.screenshot({
    path: `${root}/exec62-${name}-${width}.png`,
    animations: 'disabled',
    fullPage: name !== 'search',
  });
}
for (const width of [1440, 390]) {
  test('B1 归档、恢复、目录联动与真实消息定位 ' + width, async ({ page, request }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    const seed = await (await request.post('/api/__offline/conversation-browsing-seed')).json();
    const path = '/api/conversations/' + seed.conversation_id;
    expect((await request.patch(path, { data: { archived: true } })).ok()).toBeTruthy();
    await page.goto('/');
    const trigger = page.getByRole('button', { name: '搜索全部会话', exact: true });
    const dialog = page.getByRole('dialog', { name: '搜索全部会话' });
    await expect(trigger).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(dialog).toHaveCount(0);
    if (width === 390) {
      const add = (await page.locator('.new-chat').boundingBox())!;
      const search = (await trigger.boundingBox())!;
      expect(add.x + add.width).toBeLessThan(search.x);
      expect(Math.abs(add.y - search.y)).toBeLessThan(3);
      await page.getByRole('button', { name: '最近对话' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '搜索全部会话' }).click();
      await expect(page.locator('dialog[open]')).toHaveCount(1);
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
    }
    // 接替旧预览页的焦点首尾循环、Escape 与触发器回焦断言。
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('searchbox')).toBeFocused();
    const close = dialog.getByRole('button', { name: '关闭搜索全部会话' });
    await close.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('link', { name: '开始新对话' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog.getByRole('button', { name: '全部（含已归档）' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // 两组真实样本超过默认的每页 20 条，验证游标翻页与结果去重。
    expect((await request.post('/api/__offline/conversation-browsing-seed')).ok()).toBeTruthy();
    await dialog.getByRole('searchbox').fill('浏览测试-');
    await dialog.getByRole('button', { name: '搜索', exact: true }).click();
    await expect(dialog.getByRole('article')).toHaveCount(20);
    await dialog.getByRole('button', { name: '加载更多会话' }).click();
    const links = dialog.getByRole('link', { name: '打开', exact: true });
    await expect.poll(() => links.count()).toBeGreaterThan(20);
    const urls = await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href')));
    expect(new Set(urls).size).toBe(urls.length);
    const hit = '独有命中词-' + seed.token;
    await dialog.getByRole('searchbox').fill(hit);
    await dialog.getByRole('button', { name: '搜索', exact: true }).click();
    const row = dialog.getByRole('article').filter({ hasText: hit });
    await expect(row.getByText('已归档')).toBeVisible();
    await expect(row.locator('a button,button a,[role=button] button')).toHaveCount(0);
    await expect(row.getByRole('link', { name: '打开' })).toHaveAttribute(
      'href',
      '/chat/' + seed.conversation_id + '?message=' + seed.anchor_id,
    );
    await shot(page, 'search');
    await dialog.getByRole('button', { name: '仅活跃' }).click();
    await expect(dialog.getByText('没有找到匹配的会话')).toBeVisible();
    await dialog.getByRole('button', { name: '仅已归档' }).click();
    const response = page.waitForResponse(
      (r) => r.url().endsWith(path) && r.request().method() === 'PATCH',
    );
    await row.getByRole('button', { name: '恢复' }).click();
    expect((await response).ok()).toBe(true);
    await expect(dialog.getByText('没有找到匹配的会话')).toBeVisible();
    await dialog.getByRole('button', { name: '仅活跃' }).click();
    await row.getByRole('link', { name: '打开' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('article', { name: '搜索命中的消息' })).toContainText(hit);
    await page.goto('/conversations');
    await expect(dialog).toBeVisible();
    await close.click();
    await expect(page).toHaveURL((url) => url.pathname === '/' && !url.searchParams.has('search'));
    await page.reload();
    await expect(trigger).toBeVisible();
    await expect(dialog).toHaveCount(0);
  });
  test('系统四标签、兼容入口、学习内外层和文件 ' + width, async ({ page, request }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    const tab = (name: RegExp) => page.getByRole('tab', { name });
    await page.goto('/system');
    const executor = page.getByRole('region', { name: '执行器与队列' });
    await expect(executor).toContainText('工作台外部接入服务');
    await expect(executor).toContainText('本机编码连接器');
    await shot(page, 'health');
    await executor.getByRole('link', { name: /查看运行记录/ }).click();
    await page.getByRole('button', { name: /^进行中/ }).click();
    await expect(page).toHaveURL('/system?tab=runs&view=active');
    await page.getByRole('button', { name: '重新检查' }).click();
    await shot(page, 'runs');
    await tab(/外部接入与策略/).click();
    await expect(page.locator('#coding-bridge + #external-mcp + #download-policy')).toBeVisible();
    await expect(page.getByLabel(/允许域名/)).toBeVisible();
    await expect(
      page.locator(
        'main .button:not(.button-secondary,.button-quiet,.button-danger,.button-subtle-danger):visible',
      ),
    ).toHaveCount(1);
    await shot(page, 'integrations');
    await tab(/备份与恢复/).click();
    await expect(page.getByRole('region', { name: '备份与恢复' })).toContainText('已校验');
    await shot(page, 'maintenance');
    await page.goto('/runs?view=unread&extra=ok');
    await expect(page).toHaveURL('/system?tab=runs&view=unread&extra=ok');
    await page.goto('/sources?tab=downloads&view=settings');
    await expect(page).toHaveURL('/system?tab=integrations#download-policy');
    await expect(page.locator('#download-policy')).toBeInViewport();
    for (const id of ['coding-bridge', 'external-mcp']) {
      await page.goto('/system#' + id);
      await expect(page.locator('#' + id)).toBeInViewport();
    }
    await page.goto('/tools/groups');
    await expect(page).toHaveURL('/tools?panel=groups');
    await page.getByRole('button', { name: '关闭工具组', exact: true }).last().click();
    await expect(page).toHaveURL('/tools');
    await page.goto('/preferences?tab=review#history');
    await expect(page).toHaveURL('/memories?tab=review#history');
    const chat = await (
      await request.post('/api/conversations', { data: { title: '事务原理 ' + width } })
    ).json();
    const created = await request.post('/api/learning-tasks', {
      data: {
        conversation_id: chat.id,
        request_key: crypto.randomUUID(),
        title: '事务隔离与并发控制 ' + width,
        goal: '理解快照读与并发更新的边界',
        mode: 'interactive',
      },
    });
    expect(created.ok()).toBeTruthy();
    const task = await created.json();
    await page.goto('/learning');
    await expect(page.getByText(task.title, { exact: true }).first()).toBeVisible();
    await shot(page, 'learning');
    await tab(/风格与偏好/).click();
    await expect(page.getByRole('button', { name: '保存偏好' })).toBeVisible();
    await expect(page.getByText('在对话中新建学习')).toHaveCount(0);
    await shot(page, 'profiles');
    await page.goto('/learning-profiles?task_id=' + task.id);
    await expect(page).toHaveURL('/learning/' + task.id + '?tab=profiles');
    await expect(page.getByRole('button', { name: '保存本任务要求' })).toBeVisible();
    await shot(page, 'task-profiles');
    await tab(/框架与进展/).click();
    await expect(page.getByRole('button', { name: '添加知识单元' })).toBeVisible();
    await shot(page, 'task');
    await page.goto('/files?path=outputs/reader-note.md');
    await expect(page.getByText('工作区文件', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '返回材料与来源' })).toHaveAttribute(
      'href',
      '/sources',
    );
    await shot(page, 'file');
  });
}
