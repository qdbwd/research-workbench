import { expect, test, type Locator, type Page } from '@playwright/test';
import { chooseSelect } from './choose-select';

const evidence = process.env.KNOWLEDGEOPS_VERIFICATION_DIR ?? '../artifacts/verification/exec10';

async function capture(page: Page, name: string, focus?: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await focus?.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: evidence + '/screenshots/' + name + '-' + width + '.png',
      fullPage: !focus && !(await page.getByRole('dialog').count()), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

async function sameRow(left: Locator, right: Locator) {
  await expect.poll(async () => {
    const second = await right.elementHandle();
    if(!second) return false;
    try{return await left.evaluate((first,other)=>{
      const a=first.getBoundingClientRect(), b=other.getBoundingClientRect();
      return a.width>0 && b.width>0 && a.x < b.x && a.y < b.bottom && b.y < a.bottom;
    },second);}finally{await second.dispose();}
  }).toBe(true);
}

async function bordered(locator: Locator) {
  await expect(locator).toHaveCSS('border-top-width', '1px');
  await expect(locator).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
}

async function openGuide(scope: Page | Locator, label: string) {
  const control = scope.getByRole('button', { name: label, exact: true });
  expect(await control.evaluate(node => [...node.children].map(part => part.textContent))).toEqual([label, '?']);
  if ((await control.getAttribute('aria-expanded')) === 'false') await control.click();
  await expect(control).toHaveAttribute('aria-expanded', 'true');
  await control.evaluate(async button=>{
    const panel=document.getElementById(button.getAttribute('aria-controls') ?? '');
    if(!panel) throw Error('缺少关联的展开面板');
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    await Promise.allSettled(panel.getAnimations({subtree:true}).filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a=>a.finished));
  });
}

async function startRun(page: Page, title: string) {
  const conversation = await page.request.post('/api/conversations', { data: { title } });
  expect(conversation.ok()).toBeTruthy();
  const { id } = await conversation.json();
  const message = await page.request.post('/api/conversations/' + id + '/messages', {
    data: { content: title, request_key: crypto.randomUUID() },
  });
  expect(message.status()).toBe(202);
  return { conversationId: id, runId: (await message.json()).id as string };
}

test('global switches, browser detail and main tool configuration match the approved layouts', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/tools');
  const policy = page.getByRole('form', { name: '工具策略配置' });
  const save = policy.getByRole('button', { name: '保存工具配置' });
  await policy.getByRole('button', { name: '管理全部工具' }).click();
  const picker = page.getByRole('dialog', { name: '全局工具开关', exact: true });
  await openGuide(picker, '使用说明');
  await expect(picker.getByText(/内置工具随应用提供/)).toBeVisible();
  const filter = picker.getByRole('combobox', { name: '分组筛选' });
  await expect(filter).toContainText('筛选：全部分组');
  await filter.click();
  const choices = picker.getByRole('listbox');
  await expect(choices).toHaveCSS('border-top-left-radius', '12px');
  await expect(choices).toHaveCSS('transition-duration', /0\.2s/);
  await choices.getByRole('option', { name: '浏览器操作（Playwright）' }).click();
  const browser = picker.getByRole('region', { name: '浏览器操作（Playwright）', exact: true });
  await expect(browser.getByRole('checkbox')).toHaveCount(7);
  const navigate = browser.getByRole('checkbox', { name: '打开网页' });
  await expect(browser.getByText('打开获准的 HTTP(S) 页面并开始观察')).toBeVisible();
  await expect(browser.getByRole('article').first()).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await capture(page, 'global-tools');
  await browser.getByRole('button', { name: '查看打开网页详情' }).click();
  const detail = page.getByRole('region', { name: '打开网页', exact: true });
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(detail.getByText('browser_navigate', { exact: true })).toBeVisible();
  await expect(detail.getByRole('table')).toContainText('url');
  await expect(detail.getByRole('table')).toContainText('必填');
  await capture(page, 'tool-parameters');
  await detail.getByRole('button', { name: '查看原始 Schema' }).click();
  await expect(detail.locator('pre')).toContainText('"url"');
  await capture(page, 'tool-schema');
  await detail.getByRole('button', { name: '返回参数表格' }).click();
  await detail.getByRole('button', { name: '关闭', exact: true }).click();

  const wasChecked = await navigate.isChecked();
  const groupToggle = browser.getByRole('button', { name: /整组(启用|停用)/ });
  const enabling = (await groupToggle.textContent()) === '整组启用';
  await groupToggle.click();
  if (enabling) await expect(navigate).toBeChecked();
  else await expect(navigate).not.toBeChecked();
  await chooseSelect(filter, '全部分组');
  await expect(picker.getByRole('region', { name: '知识与材料', exact: true })).toBeVisible();
  await picker.getByRole('button', { name: '取消', exact: true }).click();
  await expect(save).toBeDisabled();
  await policy.getByRole('button', { name: '管理全部工具' }).click();
  expect(await picker.getByRole('checkbox', { name: '打开网页' }).isChecked()).toBe(wasChecked);
  await picker.getByRole('button', { name: '完成', exact: true }).click();

  await policy.getByRole('link',{name:'前往技能管理 ↗'}).click();
  await expect(page).toHaveURL(/\/skills$/);
  await openGuide(page,'使用说明');
  await expect(page.getByRole('article',{name:'代码文档'})).toBeVisible();
  await capture(page,'global-skills');
  await page.goBack();

  await policy.getByRole('button', { name: '配置选择' }).click();
  const main = page.getByRole('dialog', { name: '主智能体工具', exact: true });
  await openGuide(main, '使用说明');
  const inherit = main.getByRole('checkbox', { name: '继承全局默认本地工具选择' });
  if (!(await inherit.isChecked())) await inherit.check();
  await expect(main.getByRole('button', { name: '选择工具组' })).toBeDisabled();
  await inherit.uncheck();
  await expect(main.getByRole('region', { name: '工具组', exact: true })).toBeVisible();
  await expect(main.getByRole('region', { name: '额外单独工具', exact: true })).toBeVisible();
  await main.getByRole('button', { name: '选择工具组' }).click();
  const groups = main.getByRole('region', { name: '工具组', exact: true });
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await groups.getByRole('checkbox', { name: '知识读取', exact: true }).check();
  await groups.getByRole('checkbox', { name: '材料读取', exact: true }).check();
  await groups.getByRole('button', { name: '完成', exact: true }).click();
  await expect(main.getByRole('region', { name: '工具组', exact: true })).toContainText('已选 2 项');
  await capture(page, 'main-tool-configuration');
  await main.getByRole('button', { name: '取消', exact: true }).click();
  await expect(save).toBeDisabled();
});

test('management toolbars, guides and single-column cards match the approved layouts', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/tools');
  await page.getByRole('button', { name: '管理工具组' }).click();
  const groups = page.getByRole('dialog', { name: '管理工具组', exact: true });
  await openGuide(groups, '使用说明');
  await sameRow(groups.getByRole('searchbox', { name: '搜索工具组' }),
    groups.getByRole('button', { name: '创建工具组', exact: true }));
  const groupCard = groups.getByRole('article').first();
  const members = groupCard.getByRole('button', { name: '查看成员', exact: true });
  await bordered(members);
  expect((await members.boundingBox())!.height).toBe((await groupCard.getByRole('button', { name: /^编辑/ }).boundingBox())!.height);
  await capture(page, 'tool-groups');
  await page.goto('/tools/groups');
  await openGuide(groups, '使用说明');

  await page.goto('/skills');
  await openGuide(page, '使用说明');
  const search = page.getByRole('searchbox', { name: '搜索技能' });
  const archived = page.getByRole('checkbox', { name: '显示已归档' });
  await sameRow(search, archived);
  await sameRow(search, page.getByRole('link', { name: '查看技能复盘' }));
  await bordered(page.getByRole('button', { name: '查看正文', exact: true }).first());
  await page.setViewportSize({ width: 390, height: 844 });
  await sameRow(search, archived);
  expect((await search.boundingBox())!.width).toBeGreaterThan(150);
  const archiveBox = (await archived.boundingBox())!;
  const importBox = (await page.getByRole('button', { name: '导入技能', exact: true }).boundingBox())!;
  expect(importBox.y).toBeGreaterThan(archiveBox.y);
  await capture(page, 'skills');

  const roles = ['资料查证助手', '材料审阅助手'];
  const suffix = crypto.randomUUID().slice(0, 8);
  const names = roles.map((_, index) => 'a2-reader-' + index + '-' + suffix);
  for (const [index, display_name] of roles.entries()) {
    const response = await page.request.post('/api/subagents', { data: {
      name: names[index], display_name, description: '并行核对固定证据和原文。',
      system_prompt: '只读取已获准的材料。', tools: ['read_source'], tool_groups: [], skills: [], enabled: true,
    } });
    expect(response.status()).toBe(201);
  }
  await page.goto('/subagents');
  await openGuide(page, '使用说明');
  const [first, second] = roles.map((name, index) => page.getByRole('region', { name, exact: true })
    .filter({ has: page.getByText(names[index], { exact: true }) }));
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  const a = (await first.boundingBox())!;
  const b = (await second.boundingBox())!;
  expect(Math.abs(a.x - b.x)).toBeLessThan(1);
  expect(Math.abs(a.width - b.width)).toBeLessThan(1);
  expect(a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
  for (const label of ['查看有效工具', '停用', '删除']) await bordered(first.getByRole('button', { name: label, exact: true }));
  const edit = first.getByRole('link', { name: '编辑配置' });
  await bordered(edit);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileHeading = (await first.getByRole('heading', { name: roles[0] }).boundingBox())!;
  const mobileAction = (await edit.boundingBox())!;
  expect(mobileHeading.width).toBeGreaterThan(85);
  expect(mobileAction.y).toBeGreaterThanOrEqual(mobileHeading.y + mobileHeading.height);
  await capture(page, 'subagents');
  await edit.click();
  await openGuide(page, '使用说明');

  const response = await page.request.post('/api/conversations', { data: { title: '检查点机制专题' } });
  expect(response.ok()).toBeTruthy();
  const task = await page.request.post('/api/learning-tasks', { data: {
    conversation_id: (await response.json()).id, request_key: crypto.randomUUID(),
    title: '检查点机制专题', goal: '通过示例理解持久化与恢复。', mode: 'interactive',
  } });
  expect(task.ok()).toBeTruthy();
  const { id: taskId } = await task.json();
  await page.goto('/learning');
  await openGuide(page, '使用说明');
  await expect(page.getByText('把长篇资料或专题拆成有序学习单元，通过整理、读者追问和审读沉淀为知识文章。')).toBeVisible();
  const configuration = page.getByRole('tab', { name: '风格与偏好' });
  await expect(configuration).toHaveCSS('border-bottom-width','2px');
  const taskDetails = page.getByRole('link', { name: '查看详情' })
    .and(page.locator('a[href="/learning/' + taskId + '"]'));
  await bordered(taskDetails);
  await capture(page, 'learning');
  await taskDetails.click();
  await expect(page.getByRole('button', { name: '使用说明', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('link', { name: '返回学习与整理' }).click();
  await configuration.click();
  await bordered(page.getByRole("link",{name:/管理读者替身/}));
  await openGuide(page, '使用说明');
  // 保存保留在卡片，其余操作已经移入菜单。分别核验触发器和同组菜单项的高度。
  const more = page.getByRole('button', { name: '更多操作', exact: true });
  const save = page.getByRole('button', { name: '保存偏好', exact: true });
  await more.click();
  const menu = page.getByRole('menu', { name: '学习风格更多操作' });
  const exportConfig = menu.getByRole('menuitem', { name: '导出当前配置' });
  const actions = [
    menu.getByRole('menuitem', { name: /^(停用|启用)当前自定义风格$/ }),
    exportConfig,
    menu.getByRole('menuitem', { name: '版本历史与恢复' }),
  ];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await bordered(more);
    await bordered(menu);
    await expect(save).toBeEnabled();
    await expect(exportConfig).toHaveAttribute('href', /\/api\/learning-profiles\/.+\/export$/);
    for (const action of actions) await expect(action).toBeVisible();
    const heights = await Promise.all(actions.map(action => action.evaluate(node => node.getBoundingClientRect().height)));
    expect(new Set(heights).size).toBe(1);
  }
  await capture(page, 'learning-profiles');
});

test('knowledge review and sources keep full-width rows with bordered actions', async ({ page }) => {
  test.setTimeout(60000);
  expect((await page.request.post('/api/__offline/lifecycle-seed')).ok()).toBeTruthy();
  await page.goto('/knowledge/reviews');
  await openGuide(page, '审阅说明');
  const draft = page.getByRole('article').filter({ hasText: '生命周期保留规则' });
  const review = draft.getByRole('link', { name: '审阅草稿 ↗' });
  await bordered(review);
  await capture(page, 'knowledge-reviews');
  await review.click();
  await expect(page.getByRole('heading', { name: '审阅知识变更' })).toBeVisible();

  await page.goto('/sources');
  await openGuide(page, '使用说明');
  const source = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '生命周期独立资料' }) });
  const original = source.getByRole('link', { name: '查看原文' });
  await bordered(original);
  const removeSource = source.getByRole('button', { name: '删除材料 生命周期独立资料' });
  await expect(removeSource).toHaveCSS('border-top-width', '1px');
  await expect(removeSource).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(removeSource.locator('svg')).toBeVisible();
  await capture(page, 'sources');
  await original.click();
  await bordered(page.getByRole('link', { name: '查看分块与向量 ↗' }));
});

test('approval card shows exact command and confirmation scopes at both widths', async ({ page }) => {
  test.setTimeout(60000);
  const { runId } = await startRun(page, '核对工作区审批');
  const seeded = await page.request.post('/api/__offline/execution/' + runId);
  expect((await seeded.json()).outcome.kind).toBe('waiting_approval');
  await page.goto('/runs/' + runId);
  const approval = page.getByRole('article').filter({ has: page.getByRole('button', { name: '仅本次批准' }) });
  await expect(approval.getByText('等待你确认', { exact: true })).toBeVisible();
  await expect(approval.locator('pre')).toContainText('harness-marker.txt');
  await bordered(approval.getByRole('button', { name: '拒绝执行' }));
  const remember = approval.getByRole('button', { name: '批准并记住此命令' });
  await expect(remember).toHaveCount(0);
  // 含重定向的命令不可记忆，另起真实简单命令审批验证两种授权范围。
  const simple = await startRun(page, '核对可记忆命令');
  const pending = await page.request.post('/api/__offline/execution/' + simple.runId + '?simple=true');
  expect((await pending.json()).outcome.kind).toBe('waiting_approval');
  await page.goto('/runs/' + simple.runId);
  const command = approval.locator('pre');
  await expect(command).toContainText('git status --short');
  await expect(command).toHaveCSS('padding-left', '0px');
  await expect(command).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await bordered(remember);
  await capture(page, 'execution-approval', approval);
  await remember.click();
  const scopes = page.getByRole('dialog', { name: '减少重复询问' });
  await expect(scopes.getByRole('button', { name: '本会话允许' })).toBeEnabled();
  await expect(scopes.getByRole('button', { name: '保存为跨会话规则' })).toBeEnabled();
  await page.keyboard.press('Escape');
});

test('numbered question options and free input send a single revision-bound response', async ({ page }) => {
  test.setTimeout(60000);
  const { runId } = await startRun(page, '整理说明前核对读者');
  const seeded = await page.request.post('/api/__offline/question/' + runId + '?three_options=true');
  expect((await seeded.json()).status).toBe('waiting_input');
  const questionsUrl = '/api/runs/' + runId + '/questions';
  const [stored] = await (await page.request.get(questionsUrl)).json();
  expect(stored.request.options).toEqual(['初学者', '有经验的读者', '按章节区分读者']);
  await page.goto('/runs/' + runId);
  const card = page.getByRole('article').filter({ has: page.getByRole('button', { name: '提交回答' }) });
  const options = ['初学者', '有经验的读者', '按章节区分读者'].map(name => card.getByRole('button', { name, exact: true }));
  for (const [index, option] of options.entries()) await expect(option).toContainText(String(index + 1));
  const positions = await Promise.all(options.map(option => option.boundingBox()));
  expect(positions.every((position, index) => position && position.x === positions[0]?.x &&
    (index === 0 || position.y > positions[index - 1]!.y))).toBe(true);
  await options[0].click();
  await expect(options[0]).toHaveAttribute('aria-pressed', 'true');
  await capture(page, 'run-questions', card);
  await card.getByRole('textbox', { name: '你的回答' }).fill('先介绍概念，再给实践例子');
  await expect(options[0]).toHaveAttribute('aria-pressed', 'false');
  const response = page.waitForResponse(item => item.url().includes(questionsUrl + '/') && item.request().method() === 'POST');
  await card.getByRole('button', { name: '提交回答' }).click();
  const saved = await response;
  expect(saved.ok()).toBeTruthy();
  expect(saved.request().postDataJSON()).toEqual({ expected_revision: stored.revision, kind: 'text', value: '先介绍概念，再给实践例子' });
});

test('system guide and run link remain accessible at both widths',async({page})=>{
  await page.goto('/system');
  const backlog = page.getByRole('region', { name: '执行器与队列' });
  await openGuide(page.locator('.page-title'), '使用说明');
  await bordered(backlog.getByRole('link', { name: '查看运行记录 ↗' }));
  await capture(page, 'system-backlog', backlog);
});
