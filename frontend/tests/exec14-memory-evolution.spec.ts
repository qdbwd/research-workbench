import { expect, test, type Locator, type Page } from '@playwright/test';
import { chooseSelect } from './choose-select';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/exec14/screenshots';

async function capture(page: Page, name: string, width: number, fullPage = true) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: screenshots + '/exec14-' + name + '-' + width + '.png',
    animations: 'disabled', fullPage });
}

async function assertDropdown(trigger: Locator, width: number) {
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();
  const id = await trigger.getAttribute('aria-controls');
  const list = trigger.page().locator('[id=' + JSON.stringify(id) + ']');
  await expect(list).toBeVisible();
  await expect(list.getByRole('option')).toHaveCount(5);
  const box = (await list.boundingBox())!;
  expect(box.height).toBeGreaterThan(80);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(trigger.page().viewportSize()!.height);
  const lastOption = list.getByRole('option').last();
  await lastOption.scrollIntoViewIfNeeded();
  // 能命中浮层内的选项，排除父级 ScrollPanel 裁切或被相邻卡片遮挡。
  await lastOption.click({ trial: true });
  return list;
}

// 两种宽度的真实空态先运行，随后才写入复盘与记忆夹具。
for (const width of [1440, 390]) {
  test('EXEC-14 empty memory, review and curator layouts at ' + width + 'px', async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    // 在专用隔离服务中先验证无任何业务数据时的真实空态。
    await page.goto('/memories');
    await expect(page.getByText('还没有长期记忆')).toBeVisible();
    await capture(page, 'empty-memory', width);
    await page.getByRole('button', { name: '复盘中心' }).click();
    await expect(page.getByText('暂无近期复盘任务')).toBeVisible();
    await expect(page.getByRole('combobox', { name: '变更状态' })).toBeDisabled();
    await expect(page.getByText(/可切换上方状态筛选/)).toHaveCount(0);
    await capture(page, 'empty-review', width);
    await page.getByRole('button', { name: '周期整理' }).click();
    await expect(page.getByText('暂无符合规则的整理候选')).toBeVisible();
    await expect(page.getByText('暂无周期整理建议或历史记录')).toBeVisible();
    await capture(page, 'empty-curator', width);
  });
}

for (const width of [1440, 390]) {
  test('EXEC-14 three tabs, slot links, and concurrent revision at ' + width + 'px', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    const response = await page.request.post('/api/__offline/exec14/' + width);
    expect(response.ok()).toBe(true);
    const fixture = await response.json();
    await page.goto('/memories');
    const memory = page.locator('article').filter({ has: page.getByText(fixture.user.content, { exact: true }) });
    const system = page.locator('article').filter({ has: page.getByText(fixture.system.content, { exact: true }) });
    const tab = (name: string) => page.getByRole('navigation', { name: '记忆与进化视图' }).getByRole('button', { name });
    await expect(memory.getByRole('link', { name: /自动注入读者画像/ })).toBeVisible();
    await expect(system.getByText(/仅 Agent 系统经验/)).toBeVisible();
    await expect(system.getByRole('link', { name: /注入读者画像/ })).toHaveCount(0);
    await expect(page.locator('button [role="progressbar"]')).toHaveCount(0);
    await page.getByRole('button', { name: '环境与系统知识（system）' }).click();
    await expect(page.getByRole('button', { name: '环境与系统知识（system）' })).toHaveAttribute('aria-pressed', 'true');
    await expect(memory).toHaveCount(0);
    await page.getByRole('button', { name: '全部槽位' }).click();
    await expect(memory.getByRole('textbox')).toHaveCount(0);
    const profileLink = page.getByRole('link', { name: /学习风格与偏好/ });
    await expect(profileLink).toHaveCSS('border-top-width', '1px');
    await expect(page.getByRole('button', { name: '新增记忆' })).toHaveCSS('border-top-width', '1px');
    await memory.getByRole('button',{name:'更多操作'}).click();
    for (const label of ['固定', '锁定', '停用', '移入回收站']) {
      await expect(memory.getByRole('button', { name: label })).toHaveCSS('height', width === 390 ? '36px' : '32px');
    }
    await memory.getByRole('button',{name:'更多操作'}).click();
    const query = await page.getByRole('textbox', { name: '查找相关记忆' }).boundingBox();
    const topic = await page.getByRole('textbox', { name: '适用主题（可选）' }).boundingBox();
    if (width === 1440) {
      expect(query?.width).toBe(200);
      expect(topic?.width).toBe(140);
      expect(query?.y).toBe(topic?.y);
    } else {
      expect(topic!.y).toBeGreaterThan(query!.y);
      const injection = memory.getByRole('link', { name: /自动注入读者画像/ });
      expect.soft(await injection.evaluate((el) => getComputedStyle(el).alignItems)).toBe('center');
      const controls = [profileLink, ...['立即复盘', '自进化设置', '管理类别'].map(
        (name) => page.getByRole('button', { name, exact: true }),
      )];
      const heights = await Promise.all(controls.map((control) =>
        control.evaluate((el) => el.getBoundingClientRect().height),
      ));
      expect(heights[0]).toBeGreaterThanOrEqual(36);
      expect(heights).toEqual(Array(4).fill(heights[0]));
    }
    await capture(page, 'memory', width);

    await page.getByRole('button', { name: '新增记忆' }).click();
    const dialog = page.getByRole('dialog', { name: '新增长期记忆' });
    await expect(dialog.getByRole('combobox')).toHaveCount(3);
    await expect(dialog.getByRole('combobox',{name:'适用范围'})).toBeVisible();
    await capture(page, 'create', width, false);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await memory.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(memory.getByRole('combobox')).toHaveCount(3);
    await chooseSelect(memory.getByRole('combobox', { name: '适用范围' }), 'topic');
    await expect(memory.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await memory.getByRole('textbox', { name: /指定主题名称/ }).fill('支付网关压测');
    const draft = memory.getByRole('textbox', { name: /记忆正文/ });
    await draft.fill('浏览器正在保留未保存的草稿');
    await system.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(memory.getByText(/未保存的修改/)).toBeVisible();
    await expect(memory.getByRole('button', { name: '放弃本地修改并重新加载' })).toBeEnabled();
    await capture(page, 'draft-switch', width);
    await memory.getByRole('button', { name: '继续编辑' }).click();
    await expect(draft).toHaveValue('浏览器正在保留未保存的草稿');
    await memory.getByRole('button',{name:'更多操作'}).click();
    await expect(memory.getByRole('button', { name: '停用' })).toBeDisabled();
    await expect(memory.getByRole('button', { name: '固定' })).toBeDisabled();
    const changed = await page.request.patch('/api/memories/' + fixture.user.id, {
      data: { expected_revision: fixture.user.revision, content: fixture.user.content + '。' },
    });
    expect(changed.ok()).toBe(true);
    const conflict = page.waitForResponse(reply => reply.status() === 409
      && reply.url().endsWith('/api/memories/' + fixture.user.id));
    await memory.getByRole('button', { name: '保存修改' }).click();
    await conflict;
    await expect(draft).toHaveValue('浏览器正在保留未保存的草稿');
    await expect(memory.getByRole('alert')).toContainText('修订已变化');
    await capture(page, 'conflict', width);
    await memory.getByRole('button', { name: '放弃本地修改并重新加载' }).click();
    const updated = page.locator('article').filter({ has: page.getByText(fixture.user.content + '。', { exact: true }) });
    await expect(updated.getByRole('textbox', { name: /记忆正文/ })).toHaveValue(fixture.user.content + '。');

    await profileLink.click();
    await expect(page).toHaveURL('/learning?tab=profiles');
    await expect(page.getByText(/只从「用户画像（user）」槽位选择/)).toBeVisible();
    await expect(page.getByText(fixture.user.content + '。', { exact: false })).toBeVisible();
    await expect(page.getByText(fixture.system.content, { exact: false })).toHaveCount(0);
    await capture(page, 'reader-profile', width);
    await page.getByRole('link', { name: /去维护/ }).click();
    await expect(page).toHaveURL('/memories');

    const [reviewPending, curatorPending] = await Promise.all([
      page.request.get('/api/evolution/changes?exclude_job_type=curator&review_state=pending_review'),
      page.request.get('/api/evolution/changes?job_type=curator&review_state=pending_review'),
    ]);
    await expect(tab('复盘中心').locator('[data-pending-count]')).toHaveText(String((await reviewPending.json()).length));
    await expect(tab('周期整理').locator('[data-pending-count]')).toHaveText(String((await curatorPending.json()).length));
    await tab('复盘中心').click();
    const jobs = page.getByRole('region', { name: '近期复盘任务' }).last();
    const changes = page.getByRole('region', { name: '记忆与技能变更' }).last();
    const reviewCard = '单次复盘修改对话结构' + fixture.suffix;
    await expect(changes.getByText(reviewCard)).toBeVisible();
    await expect(changes.getByText(/较早整理建议仍待审核/)).toHaveCount(0);
    await expect(jobs.getByText('周期整理', { exact: true })).toHaveCount(0);
    await expect(jobs.getByText('复盘模型响应未通过结构校验').first()).toBeVisible();
    await capture(page, 'review', width);
    const layout = await jobs.evaluate(node => {
      const grid = node.parentElement!.parentElement!;
      return getComputedStyle(grid).gridTemplateColumns.split(' ').length;
    });
    expect(layout).toBe(width === 1440 ? 2 : 1);
    await jobs.getByRole('button', { name: fixture.title }).first().click();
    await expect(page.getByText(/正在查看/)).toContainText(fixture.title);
    await expect(changes.getByText(reviewCard)).toBeVisible();
    const states = page.getByRole('combobox', { name: '变更状态' });
    const reviewMenu = await assertDropdown(states, width);
    await capture(page, 'review-dropdown', width, false);
    await reviewMenu.getByRole('option', { name: /^待审核/ }).click();
    await expect(changes.getByText(reviewCard)).toBeVisible();
    await page.getByRole('button', { name: '查看全部变更' }).click();
    await chooseSelect(states, 'rejected');
    await expect(changes.getByText('检测到疑似凭据模式').first()).toBeVisible();
    await chooseSelect(states, 'applied');
    const reviewConflict = changes.getByRole('article').filter({ hasText: '自动应用的复盘修订' + fixture.suffix });
    await expect(reviewConflict.getByRole('button', { name: '单项回滚' })).toHaveCount(0);
    await expect(reviewConflict.getByText('该记忆后续已有新改动，无法直接一键回滚；可在记忆清单中查看修订历史或编辑')).toBeVisible();
    const reviewConflictLink = reviewConflict.getByRole('link', { name: '去编辑记忆 ↗' });
    await expect(reviewConflictLink).toBeVisible();
    await expect(reviewConflictLink).toHaveAttribute('href', '/memories');
    const reviewConflictRows = await page.request.get('/api/evolution/changes?job_type=memory_review');
    expect(reviewConflictRows.ok()).toBe(true);
    const reviewConflictMatches = ((await reviewConflictRows.json()) as Array<{ id: string; target_id: string; diff_summary: { reason: string } }>)
      .filter(row => row.target_id === fixture.user.id && row.diff_summary.reason === '自动应用的复盘修订' + fixture.suffix);
    expect(reviewConflictMatches).toHaveLength(1);
    const reviewConflictRollback = await page.request.post('/api/evolution/changes/' + reviewConflictMatches[0].id + '/rollback');
    expect(reviewConflictRollback.status()).toBe(409);
    expect(await reviewConflictRollback.json()).toMatchObject({ detail: '目标记忆修订已变化，请刷新后再回滚' });
    await capture(page, 'review-conflict', width);

    await tab('周期整理').click();
    await expect(page.getByRole('switch', { name: /启用模型生成语义合并草稿/ })).not.toBeChecked();
    await expect(page.getByRole('region', { name: '整理候选预览' }).getByText(/跨渠道幂等目标/).first()).toBeVisible();
    const history = page.getByRole('region', { name: '周期整理建议与历史' }).last();
    await expect(history.getByText('较早整理建议仍待审核' + fixture.suffix)).toBeVisible();
    await expect(history.getByText(reviewCard)).toHaveCount(0);
    await expect(history.getByRole('link', { name: '所属整理任务' }).first()).toBeVisible();
    await expect(states).toContainText('状态：待审核');
    await capture(page, 'curator', width);
    const curatorMenu = await assertDropdown(states, width);
    await capture(page, 'curator-dropdown', width, false);
    await curatorMenu.getByRole('option', { name: /^已应用/ }).click();
    const curatorConflict = history.getByRole('article').filter({ hasText: '已应用的整理历史' + fixture.suffix });
    await expect(curatorConflict.getByRole('button', { name: '单项回滚' })).toHaveCount(0);
    await expect(curatorConflict.getByText('该记忆后续已有新改动，无法直接一键回滚；可在记忆清单中查看修订历史或编辑')).toBeVisible();
    const curatorConflictLink = curatorConflict.getByRole('link', { name: '去编辑记忆 ↗' });
    await expect(curatorConflictLink).toBeVisible();
    await expect(curatorConflictLink).toHaveAttribute('href', '/memories');
    const curatorConflictRows = await page.request.get('/api/evolution/changes?job_type=curator');
    expect(curatorConflictRows.ok()).toBe(true);
    const curatorConflictMatches = ((await curatorConflictRows.json()) as Array<{ id: string; target_id: string; diff_summary: { reason: string } }>)
      .filter(row => row.target_id === fixture.user.id && row.diff_summary.reason === '已应用的整理历史' + fixture.suffix);
    expect(curatorConflictMatches).toHaveLength(1);
    const curatorConflictRollback = await page.request.post('/api/evolution/changes/' + curatorConflictMatches[0].id + '/rollback');
    expect(curatorConflictRollback.status()).toBe(409);
    expect(await curatorConflictRollback.json()).toMatchObject({ detail: '目标记忆修订已变化，请刷新后再回滚' });
    await capture(page, 'curator-conflict', width);
    await expect(page.locator('select, details')).toHaveCount(0);
  });
}
