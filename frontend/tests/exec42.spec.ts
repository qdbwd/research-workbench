import { test, expect, type Page } from '@playwright/test';

test.skip(process.env.KNOWLEDGEOPS_TEST_OPERATIONS !== '1', '需要两个隔离实例与运维数据');
const folder = '../artifacts/verification/current/screenshots/';
const widths = [1440, 390];
async function viewport(page: Page, width: number) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
}
async function shot(page: Page, name: string, fullPage = false) {
  const width = page.viewportSize()!.width;
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(width);
  await page.screenshot({
    path: folder + name + '-' + width + '.png',
    fullPage,
    animations: 'disabled',
  });
}
async function pair(page: Page, name: string, full = false) {
  for (const w of widths) {
    await viewport(page, w);
    await shot(page, name, full);
  }
  await viewport(page, 1440);
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test.use({ trace: 'off' });
test.describe('F03–F05 protected instance', () => {
  test.use({ baseURL: 'http://127.0.0.1:4174' });
  test('login, expired cookie, real message throttle, logout and login cooldown', async ({
    page,
    context,
  }) => {
    test.setTimeout(90000);
    await page.goto('/system');
    await expect(page).toHaveURL(/\/login\?next=%2Fsystem$/);
    await expect(page.locator('aside')).toHaveCount(0);
    await pair(page, 'login');
    const submit = button(page, '登录工作台');
    const user = page.getByLabel('管理员用户名', { exact: true });
    const pass = page.getByLabel('密码', { exact: true });
    await submit.click();
    await expect(user).toBeFocused();
    await expect(user).toHaveAttribute('aria-invalid', 'true');
    await expect(pass).toHaveAccessibleDescription('请输入密码');
    const credentials = async () => {
      await user.fill('admin');
      await pass.fill(process.env.BROWSER_TEST_PASSWORD!);
      await submit.click();
      await expect(page).toHaveURL(/\/system$/);
      await expect(page.getByText('访问保护已开启', { exact: true })).toBeVisible();
    };
    await user.fill('admin');
    await pass.fill('invalid');
    await button(page, '显示密码').click();
    await expect(pass).toBeFocused();
    await expect(pass).toHaveAttribute('type', 'text');
    await button(page, '隐藏密码').click();
    const denied = page.waitForResponse(
      (r) => r.url().endsWith('/api/auth/login') && r.status() === 401,
    );
    await submit.click();
    await denied;
    await expect(page.getByText('用户名或密码错误')).toBeVisible();
    await pair(page, 'login-error');
    await pass.fill('edit');
    await expect(pass).toBeFocused();
    await expect(page.getByText('用户名或密码错误')).toHaveCount(0);
    await credentials();
    const week = page.waitForResponse((r) => r.url().includes('model-health?window=7d') && r.ok());
    await button(page, '近 7 天').click();
    await week;
    await expect(page.getByRole('switch', { name: '仅看严重失败' })).toBeVisible();
    await context.clearCookies();
    const expired = page.waitForResponse((r) => r.url().includes('/api/') && r.status() === 401);
    await button(page, '重新检查').click();
    await expired;
    await expect(page).toHaveURL(/\/login\?next=%2Fsystem$/);
    await credentials();
    for (const next of ['//evil.com', 'https://evil.com', '/login']) {
      await page.goto('/login?next=' + encodeURIComponent(next));
      await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:4174\/(?:\?.*)?$/);
    }
    await page.clock.install();
    const input = page.locator('#message');
    const draft = '核对本次切换的回执，保留全部输入。';
    await expect(input).toBeEnabled();
    await input.fill(draft);
    const limited = page.waitForResponse(
      (r) => r.status() === 429 && r.url().endsWith('/messages'),
    );
    await button(page, '发送').click();
    await limited;
    await expect(page.getByText(/操作过于频繁/)).toBeVisible();
    await expect(input).toHaveValue(draft);
    await expect(button(page, '发送')).toBeDisabled();
    await expect(button(page, '发送')).toHaveAccessibleDescription(/草稿已完整保留/);
    await pair(page, 'chat-limit');
    await button(page, '知道了').click();
    await expect(button(page, '发送')).toBeDisabled();
    await expect(page.getByText(/限流冷却中/)).toBeVisible();
    await expect(button(page, '发送')).toHaveAccessibleDescription(/限流冷却中，剩余 \d+ 秒/);
    await pair(page, 'chat-cooldown');
    await page.clock.fastForward(61000);
    await expect(button(page, '发送')).toBeEnabled();
    await expect(input).toHaveValue(draft);
    await page.goto('/system');
    await expect(page.getByRole('switch', { name: '仅看严重失败' })).toBeVisible();
    await button(page, '退出').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await pair(page, 'logout');
    const out = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout') && r.ok());
    await button(page, '确认退出').click();
    await out;
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByText(/已安全退出登录/)).toBeVisible();

    await user.fill('admin');
    await pass.fill('invalid');
    const locked = page.waitForResponse(
      (r) => r.url().endsWith('/api/auth/login') && r.status() === 429,
    );
    await submit.click();
    await locked;
    const cooling = page.getByRole('button', { name: /请等待/ });
    await expect(cooling).toBeDisabled();
    await expect(cooling).toHaveAccessibleDescription(/冷却结束/);
    await pair(page, 'login-limit');
    await page.clock.fastForward(61000);
    await expect(submit).toBeEnabled();
  });
});
for (const width of widths)
  test('F02 F07–F11 unprotected system and runs ' + width, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(r.status() + ' ' + r.url());
    });
    page.on('requestfailed', (r) => {
      if (!r.failure()?.errorText.includes('ERR_ABORTED')) errors.push(r.url());
    });
    await viewport(page, width);
    await page.goto('/login');
    await expect(page.locator('#message')).toBeVisible();
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:4173\/(?:\?.*)?$/);
    await expect(button(page, '退出')).toHaveCount(0);
    await page.goto('/system');
    await expect(page.getByText(/未开启（仅本机免登）/)).toBeVisible();
    const severe = page.getByRole('switch', { name: '仅看严重失败' });
    await expect(severe).toBeVisible();
    const table = page.getByRole('table').filter({ hasText: '渠道与模型' });
    for (const cell of await table.locator('th:not(:first-child),td:not(:first-child)').all()) {
      await expect(cell).toHaveCSS('white-space', 'nowrap');
      await expect(cell).toHaveCSS('text-align', 'right');
    }
    await expect(table.locator('td small').first()).toHaveCSS('font-family', /mono/i);
    await shot(page, 'system', true);
    await severe.click();
    await expect(page.getByText(/近期失败记录/)).toContainText('1/2');
    await page.getByRole('tab', { name: /备份与恢复/ }).click();
    await expect(page.getByText('fixture000001')).toBeVisible();
    await page.goto('/runs?view=all');
    const row = page.getByRole('article').filter({ hasText: '核对缓存策略与恢复流程' }).first();
    // 合并串行验收时，前序套件新增的任务会将运维样本排到后续页。
    const more = button(page, '加载更多运行');
    await expect(row.or(more).first()).toBeVisible();
    while (!(await row.count()) && (await more.count())) {
      const count = await page.getByRole('article').count();
      await more.click();
      await expect.poll(() => page.getByRole('article').count()).toBeGreaterThan(count);
    }
    await row.scrollIntoViewIfNeeded();
    const excerpt = row.locator('p.line-clamp-2');
    await expect(excerpt).toHaveCSS('-webkit-line-clamp', '2');
    await expect(excerpt).toContainText('四项核对完成');
    await expect(excerpt).not.toContainText(/---|SELECT|##|~~|!\[/);
    await expect(row.getByText('子任务 #1')).toHaveCount(0);
    await shot(page, 'runs', true);
    await row.getByRole('button', { name: '展开子任务列表' }).click();
    await expect(row.getByText('子任务 #1')).toBeVisible();
    await expect(row.getByRole('link', { name: '详情 ↗' })).toHaveCount(3);
    await shot(page, 'runs-open', true);
    await row.getByRole('link', { name: /查看全部 4 个子任务/ }).click();
    await expect(page.getByRole('button', { name: '展开排障详情' })).toHaveAttribute('aria-expanded','false');
    await expect(page.getByRole('group', { name: '运行操作' })).toBeVisible();
    await expect(page.getByRole('link', { name: '返回运行记录' })).toHaveAttribute(
      'href',
      '/system?tab=runs&view=all',
    );
    const child = page.locator('.child-run').first();
    const task = child.getByRole('region', { name: '委派任务说明' });
    const answer = child.getByRole('region', { name: '子任务产出' });
    for (const toggle of await child.getByRole('button', { name: '展开全高' }).all()) {
      expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(width === 390 ? 36 : 32);
    }
    await expect(page.getByRole('region', { name: '任务摘要' })).toContainText(/耗时 \d+\.\d 秒/);
    await expect(answer.locator('.markdown table')).toBeVisible();
    for (const [i, body] of [task, answer].entries()) {
      await expect(body).toHaveCSS('max-height', i ? '224px' : '156px');
      await expect(body).toHaveCSS('overscroll-behavior-y', width === 390 ? 'auto' : 'contain');
      expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    }
    await shot(page, 'detail', true);
    await child.scrollIntoViewIfNeeded();
    await shot(page, 'child-fixed');
    for (let i = 0; i < 2; i++)
      await child.getByRole('button', { name: '展开全高' }).first().click();
    for (const body of [task, answer]) await expect(body).toHaveCSS('max-height', 'none');
    await shot(page, 'detail-expanded', true);
    for (let i = 0; i < 2; i++)
      await child.getByRole('button', { name: '收起为定高滚动' }).first().click();
    await expect(answer).toHaveCSS('max-height', '224px');
    await child.getByRole('button', { name: /已发送的补充要求/ }).click();
    await expect(page.getByRole('dialog')).toContainText('还没有追加要求');
    expect(errors).toEqual([]);
  });
