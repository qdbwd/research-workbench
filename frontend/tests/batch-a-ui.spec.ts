import { expect, test, type Page } from '@playwright/test';

async function saveLayout(page: Page, name: string, width = 1440) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const evidenceDir = process.env.KNOWLEDGEOPS_VERIFICATION_DIR ?? '../artifacts/verification/exec09';
  await page.screenshot({ path: `${evidenceDir}/screenshots/${name}-${width}.png`,
    fullPage: (await page.getByRole('dialog').count()) === 0, animations: 'disabled' });
}

async function seed(page: Page) {
  const response = await page.request.post('/api/__offline/batch-a-ui');
  expect(response.ok()).toBe(true);
  return await response.json() as { run_id: string; conversation_id: string };
}

test('evolution scroll panel, diff and protected cleanup follow the approved interaction', async ({ page }) => {
  await seed(page);
  await page.goto('/memories?tab=review');
  const panel = page.getByRole('region', { name: '近期复盘任务' }).last();
  await expect(panel.getByText('批次 A · 支付网关证据核对')).toHaveCount(6);
  expect(await panel.evaluate(node => node.scrollHeight > node.clientHeight && node.clientHeight === 480)).toBe(true);
  expect(await panel.evaluate(node => getComputedStyle(node, '::-webkit-scrollbar').width)).toBe('6px');
  const remove = panel.getByRole('button', { name: '删除', exact: true }).first();
  await expect(remove).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(remove).toHaveCSS('color', 'rgb(107, 114, 128)');
  await remove.hover();
  await expect(remove).toHaveCSS('color', 'rgb(160, 62, 54)');
  await expect(remove).toHaveCSS('border-top-width', '1px');
  const guide = page.getByRole('region', { name: '复盘记录' }).getByRole('button', { name: '使用说明' });
  await expect(guide).toHaveAttribute('aria-expanded', 'false');
  await guide.click();
  await expect(guide).toHaveAttribute('aria-expanded', 'true');
  await page.setViewportSize({ width: 1440, height: 1000 });
  // 当前统一使用说明按用途和两个操作步骤排版。
  const purpose = page.getByText(/查看后台复盘从对话纠正与已验收成果中提炼/);
  await expect(purpose).toBeVisible();
  await expect(purpose.locator('..').getByRole('listitem')).toHaveCount(2);
  await expect(page.getByText(/清理历史任务或无效记录不会影响已生效的记忆与技能/)).toBeVisible();
  await expect(page.getByText('SKILL.md · 第 115 行附近')).toBeVisible();
  await expect(page.getByText('请附原文引用并标明缺失证据。').first()).toBeVisible();
  await saveLayout(page, 'evolution');
  await saveLayout(page, 'evolution', 390);

  await remove.click();
  const single = page.getByRole('dialog', { name: '删除复盘任务记录？' });
  await expect(single.getByRole('button', { name: '确认删除' })).toHaveCSS('border-top-color', 'rgb(245, 194, 192)');
  await single.getByRole('button', { name: '确认删除' }).click();
  await expect(panel.getByText('批次 A · 支付网关证据核对')).toHaveCount(5);
  await expect(page.getByText('SKILL.md · 第 115 行附近')).toBeVisible();
  await page.getByRole('button', { name: '清理历史任务' }).click();
  const bulk = page.getByRole('dialog', { name: '清理已结束的复盘任务历史' });
  await expect(bulk.getByRole('status')).toContainText('本次预计清理 4 条');
  await expect(bulk.getByRole('status')).toContainText('跳过 1 条');
  await saveLayout(page, 'evolution-cleanup', 390);
  await bulk.getByRole('button', { name: '确认清理' }).click();
  await expect(panel.getByText('批次 A · 支付网关证据核对')).toHaveCount(1);
  const protectedJob = panel.getByRole('button', { name: '删除', exact: true });
  await expect(protectedJob).toBeDisabled();
  await expect(protectedJob).toHaveAccessibleDescription('仅已结束且无待审核变更的任务可删除');
  await expect(panel.getByText('仅已结束且无待审核变更的任务可删除')).toBeVisible();
});

test('legacy diagnostics shows models and preserves event intervals and payload via export', async ({ page }) => {
  const fixture = await seed(page);
  await page.goto(`/runs/${fixture.run_id}/diagnostics`);
  await expect(page.getByRole('button', {name:'收起排障详情'})).toHaveAttribute('aria-expanded','true');
  await expect(page.getByRole('button', { name: /查看第 1 次模型请求/ })).toBeVisible();
  await expect(page.getByText(/底层事件流|展开事件流/)).toHaveCount(0);
  const exported = await (await page.request.get('/api/runs/'+fixture.run_id+'/export')).json();
  expect(exported.events).toHaveLength(3);
  const [queued,started,finished] = exported.events;
  expect(started).toMatchObject({kind:'started',data:{status:'running'}});
  expect(Date.parse(started.created_at)-Date.parse(queued.created_at)).toBe(120);
  expect(Date.parse(finished.created_at)-Date.parse(started.created_at)).toBe(9000);
  await saveLayout(page, 'diagnostics');
  await saveLayout(page, 'diagnostics', 390);
  await page.getByRole('button', {name:/查看第 1 次模型请求/}).click();
  const payload = page.getByRole('dialog', {name:/模型调用 #1/});
  await expect(payload).toContainText('固定复盘证据');
  await page.keyboard.press('Escape');
  await expect(payload).toHaveCount(0);
  await page.goto(`/runs/${fixture.run_id}`);
  const review = page.getByRole('region', { name: '本次复盘结果' });
  await expect(review.getByRole('article')).toHaveCount(1);
  await expect(review.getByRole('link', { name: '所属复盘任务' })).toHaveCount(0);
  await expect(review.getByRole('link', { name: /前往记忆与进化中心/ })).toBeVisible();
});

test('tool and command guides and animated select work on desktop and mobile without a global drawer', async ({ page }) => {
  await page.goto('/tools');
  await page.getByRole('button', { name: '配置浏览器' }).click();
  const browser = page.getByRole('dialog', { name: '动态浏览器取证配置' });
  await browser.getByRole('button', { name: '使用说明' }).click();
  const tools = browser.getByRole('region', { name: '内置 7 个取证工具与使用边界' });
  await expect(tools.getByRole('listitem')).toHaveCount(7);
  await expect(tools.getByText('仅主智能体可用 · 点击须来自最新观察')).toBeVisible();
  await saveLayout(page, 'browser-tools');
  await saveLayout(page, 'browser-tools', 390);
  await browser.getByText('browser_capture', { exact: true }).scrollIntoViewIfNeeded();
  await saveLayout(page, 'browser-tool-cards', 390);
  await page.setViewportSize({ width: 1440, height: 1000 });
  expect(await tools.getByRole('list').evaluate(node =>
    getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(2);
  await browser.getByText('browser_close', { exact: true }).scrollIntoViewIfNeeded();
  await saveLayout(page, 'browser-tool-cards');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press('Escape');
  await expect(browser).toHaveCount(0);

  await page.getByRole('button', { name: '命令执行规则' }).click();
  const rules = page.getByRole('dialog', { name: '命令执行规则' });
  await rules.getByRole('button', { name: '审批规则说明' }).click();
  await expect(rules.getByText(/开启「替我审批」时仍遵守拒绝与强制询问规则/)).toBeVisible();
  const select = rules.getByRole('combobox', { name: '动作', exact: true });
  await select.click();
  const options = rules.getByRole('listbox');
  await expect(options).toBeVisible();
  expect(await options.evaluate(node => getComputedStyle(node).borderRadius)).toBe('12px');
  expect(await options.evaluate(node => getComputedStyle(node).transitionDuration)).toContain('0.2s');
  await saveLayout(page, 'command-rules-select', 390);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(select).toContainText('拒绝');
  await select.click();
  await page.keyboard.press('Escape');
  await expect(rules).toBeVisible();
  await expect(select).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');

  await expect(page.getByRole('button', { name: '使用指南', exact: true })).toHaveCount(0);
});

test('run type filter and both safe cleanup previews use real eligible and protected records', async ({ page }) => {
  await seed(page);
  await page.goto('/runs?view=all');
  await page.getByRole('combobox', { name: '运行类型' }).click();
  await page.getByRole('option', { name: '仅后台复盘任务' }).click();
  await expect(page.getByRole('link', { name: '复盘记录' }).first()).toBeVisible();
  await expect(page.getByText('整理共享预算规则，先预览')).toHaveCount(0);
  await saveLayout(page, 'runs');
  await page.getByRole('button', { name: '清理旧记录' }).click();
  const cleanup = page.getByRole('dialog', { name: '清理已结束的旧运行记录' });
  await expect(cleanup.getByRole('status')).toContainText('本次预计清理');
  await cleanup.getByRole('radio', { name: /仅清理已结束的后台复盘运行/ }).check();
  await expect(cleanup.getByRole('status')).toContainText('受保护记录');
  await page.setViewportSize({ width: 390, height: 844 });
  const radio = cleanup.getByRole('radio', { name: /仅清理已结束的后台复盘运行/ });
  await expect(radio).toHaveCSS('width', '16px');
  await expect(radio).toHaveCSS('height', '16px');
  await saveLayout(page, 'runs-cleanup', 390);
  await cleanup.getByRole('button', { name: '开始安全清理' }).click();
  await expect(page.getByText(/已受理 \d+ 条运行记录清理/)).toBeVisible();
});

test('MCP permissions retain the chosen revision and effective tools filter through Select', async ({ page }) => {
  const created = await page.request.post('/api/mcp/connections', { data: {
    name: '批次 A 工具配置', config: { transport: 'stdio', command: '/workspace/.venv/bin/python', args: ['/workspace/tests/fixtures/mcp_probe.py'] },
  } });
  expect(created.ok()).toBe(true);
  const connection = await created.json();
  const discovered = await page.request.post(`/api/mcp/connections/${connection.id}/discover`, { data: {
    expected_revision: connection.revision,
  } });
  expect(discovered.ok()).toBe(true);
  await page.goto('/mcp');
  await page.getByRole('button', { name: '接入与安全说明' }).click();
  await expect(page.getByText(/内置动态浏览器取证在/)).toBeVisible();
  const card = page.getByRole('region', { name: '连接：批次 A 工具配置' });
  await card.getByRole('combobox', { name: '调用许可' }).first().click();
  await page.getByRole('option', { name: '已审查无副作用，允许自动调用' }).click();
  const saved = page.waitForResponse(response => response.request().method() === 'PATCH' &&
    response.url().endsWith(`/api/mcp/connections/${connection.id}`));
  await card.getByRole('button', { name: '保存工具许可' }).click();
  expect((await saved).ok()).toBe(true);
  await expect(card.getByRole('combobox', { name: '调用许可' }).first()).toContainText('已审查无副作用');
  await saveLayout(page, 'mcp');
  await page.goto('/tools');
  await page.getByRole('button', { name: '查看有效工具' }).click();
  const tools = page.getByRole('dialog', { name: '主智能体的有效工具' });
  await tools.getByRole('combobox', { name: '可用状态' }).click();
  await tools.getByRole('option', { name: '不可用', exact: true }).click();
  await expect(tools.getByRole('combobox', { name: '可用状态' })).toContainText('不可用');
  await expect(tools.getByRole('listitem').getByText('可用', { exact: true })).toHaveCount(0);
  const unavailable = tools.getByRole('listitem').getByText('不可用', { exact: true }).first();
  await expect(unavailable).toHaveCSS('white-space', 'nowrap');
  await expect(unavailable).toHaveCSS('flex-shrink', '0');
  await saveLayout(page, 'effective-tools');
});

test('retrieval overview emphasizes active profile coverage and states the library-only denominator', async ({ page }) => {
  await page.goto('/retrieval?tab=engine');
  const overview = page.getByRole('region', { name: '向量索引概览' });
  await expect(overview.getByText('口径：已发布知识 + 已入库材料（不含临时快照）')).toBeVisible();
  const coverage = overview.getByText('活跃档案覆盖率', { exact: true }).locator('xpath=../..');
  await expect(coverage).toHaveCSS('border-top-color', 'rgb(205, 224, 216)');
  await expect(coverage).toHaveCSS('border-top-width', '2px');
  await page.setViewportSize({ width: 1440, height: 1000 });
  expect(await overview.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(4);
  await saveLayout(page, 'retrieval');
  await saveLayout(page, 'retrieval', 390);
});
