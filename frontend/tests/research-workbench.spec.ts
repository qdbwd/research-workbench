import { expect, test } from '@playwright/test';

test('autonomous research starts only after confirming the brief and cumulative limits', async ({ page }, info) => {
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '自主研发授权验收' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'autonomy-ui', goal: '核对内部问答证据缺失位置' },
  })).json();
  const route = `/api/research-tasks/${task.id}/autonomy`;
  expect(await (await page.request.get(route)).json()).toBeNull();
  await page.goto(`/chat/${id}`);
  await page.getByRole('button', { name: '自主推进', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '自主推进' });
  await expect(dialog.getByText('核对内部问答证据缺失位置')).toBeVisible();
  const web = dialog.getByRole('switch', { name: '允许联网搜索' });
  await expect(web).toHaveAttribute('aria-checked', 'false');
  await page.screenshot({ path: info.outputPath('autonomy-desktop.png') });
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const [toggle, label] = await Promise.all([
    web.boundingBox(), dialog.getByText('允许联网搜索', { exact: true }).boundingBox(),
  ]);
  expect(toggle && label && toggle.x >= label.x + label.width).toBeTruthy();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('autonomy-narrow.png') });
  await page.setViewportSize(desktop);
  await dialog.getByText(/查看或调整安全上限/).click();
  await dialog.getByRole('spinbutton', { name: '模型请求' }).fill('3');
  await dialog.getByRole('spinbutton', { name: '活跃执行秒数' }).fill('60');
  expect(await (await page.request.get(route)).json()).toBeNull();
  const accepted = page.waitForResponse(response => response.request().method() === 'POST'
    && response.url().endsWith(route));
  await dialog.getByRole('button', { name: '开始自主推进' }).click();
  const result = await accepted;
  expect(result.ok()).toBeTruthy();
  const permit = (await result.json()).permit;
  expect(permit.budgets).toMatchObject({ model_requests: 3, active_seconds: 60 });
  await expect(dialog.getByRole('link', { name: '查看最近一次运行' })).toHaveAttribute('href', `/runs/${permit.run_id}`);
  await dialog.getByRole('button', { name: '关闭自主推进', exact: true }).click();
  const dock = page.getByRole('region', { name: '当前研发任务' });
  await dock.getByRole('button', { name: '更多研发操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '暂停研发', exact: true }).click();
  await expect(dock).toContainText('已暂停');
  expect((await (await page.request.get(route)).json()).status).toBe('paused');
});

test('fixed research delivery stays visible after requesting a revision', async ({ page }) => {
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '研发验收' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'delivery-ui', goal: '诊断内部文档回答错误' },
  })).json();
  const run = await (await page.request.post(`/api/conversations/${id}/messages`, {
    data: { content: '请交付诊断报告', request_key: 'delivery-ui-run' },
  })).json();
  const execution = await page.request.post(`/api/__offline/research-delivery/${run.id}`);
  expect((await execution.json()).outcome?.kind).toBe('research_delivery');
  await page.goto(`/chat/${id}`);
  const card = page.getByRole('region', { name: '本次产出与变更' }).last();
  await expect(page.getByRole('link', { name: '查看研发成果', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '展开', exact: true }).click();
  await card.getByRole('link', { name: '查看成果', exact: true }).click();
  const preview = page.getByRole('region', { name: '资料查看器' });
  await expect(preview.getByRole('heading', { name: '定位检索与生成故障' })).toBeVisible();
  await preview.getByRole('link', { name: '全屏打开' }).click();
  const report = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '定位检索与生成故障' }) });
  await expect(report.getByText('待验收', { exact: true })).toBeVisible();
  await expect(report.getByText('复核候选与最终上下文，再决定是否重排。')).toBeVisible();
  await report.getByRole('button', { name: /要求修订/ }).click();
  const revise = report.getByRole('button', { name: '提交修订要求并解锁研发' });
  await expect(revise).toBeDisabled();
  await report.getByRole('textbox', { name: '修订要求' }).fill('补充对生成误用情形的判断');
  await revise.click();
  await expect(report.getByText('已要求修订', { exact: true })).toBeVisible();
  await expect(report.getByText('正确材料可能在截断时被移除。')).toBeVisible();
  expect(await (await page.request.get(`/api/research-tasks/${task.id}/autonomy`)).json()).toBeNull();
});

test('research map compares fixed versions and adopts one conclusion into a new head', async ({ page }, info) => {
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '地图和版本验收' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'map-ui', goal: '查清正确候选丢在哪一环' },
  })).json();
  const root = `/api/research-tasks/${task.id}/map`;
  await page.goto(`/research/${task.id}`);
  await page.getByRole('tab', { name: /^研究地图/ }).click();
  await page.getByRole('button', { name: '新增主题', exact: true }).click();
  const add = page.getByRole('dialog', { name: '新增研究主题' });
  await add.getByLabel('具体问题').fill('正确片段是否被截断？');
  await add.getByLabel('解决标准').fill('逐条核对最终上下文');
  await add.getByLabel('结论', { exact: true }).fill('初步假设是截断。');
  await add.getByLabel('变更理由').fill('记录首个待核对假设');
  await add.getByRole('button', { name: '保存主题' }).click();
  await expect(page.getByRole('heading', { name: '正确片段是否被截断？' })).toBeVisible();
  await page.getByRole('button', { name: '新增主题', exact: true }).click();
  await add.getByLabel('具体问题').fill('核对原始试点材料');
  await add.getByLabel('解决标准').fill('检查手册适用范围');
  await add.getByLabel('变更理由').fill('增加并行的资料核对');
  await add.getByRole('button', { name: '保存主题' }).click();
  await expect(add).toHaveCount(0);
  const canvas = page.getByRole('region', { name: '研发地图', exact: true });
  await expect(page.getByRole('heading', { level: 1, name: '查清正确候选丢在哪一环' })).toBeVisible();
  await canvas.getByRole('button', { name: /^正确片段是否被截断/ }).press('Enter');
  const original = await (await page.request.get(root)).json();
  const branch = `/api/research-tasks/${task.id}/branches/${task.main_branch_id}`;
  const preview = await (await page.request.get(branch + '/commit-preview')).json();
  const baseResponse = await page.request.post(branch + '/commits', {
    data: { operation_id: 'map-compare-baseline', preview_hash: preview.preview_hash, message: '固定初步假设' },
  });
  expect(baseResponse.status()).toBe(201);
  const baseline = await baseResponse.json();
  const edit = page.getByRole('form', { name: '编辑研究主题' });
  await expect(edit).toHaveCount(0);
  await page.getByRole('button', { name: '编辑主题', exact: true }).click();
  await expect(edit).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const save = edit.getByRole('button', { name: '保存修改' });
  const status = edit.getByRole('combobox', { name: /^状态/ });
  await expect(save).toBeDisabled();
  await status.click();
  await page.getByRole('option', { name: '调研中', exact: true }).click();
  await expect(save).toBeEnabled();
  await canvas.getByRole('button', { name: /^核对原始试点材料/ }).click();
  await canvas.getByRole('button', { name: /^正确片段是否被截断/ }).click();
  await page.getByRole('button', { name: '编辑主题', exact: true }).click();
  await expect(status).toContainText('调研中');
  await edit.getByRole('textbox', { name: '结论', exact: true }).fill('也可能是模型误用。');
  await edit.getByLabel('变更理由').fill('故障有两种可能');
  await canvas.getByRole('button', { name: /核对原始试点材料/ }).click();
  await expect(page.getByRole('heading', { name: '核对原始试点材料' })).toBeVisible();
  await canvas.getByRole('button', { name: /^正确片段是否被截断/ }).click();
  await page.getByRole('button', { name: '编辑主题', exact: true }).click();
  await expect(edit.getByRole('textbox', { name: '结论', exact: true })).toHaveValue('也可能是模型误用。');
  await edit.getByRole('button', { name: '保存修改' }).click();
  await expect.poll(async () => (await (await page.request.get(root)).json()).revision_id).not.toBe(original.revision_id);
  const changed = await (await page.request.get(root)).json();
  const focusId = original.nodes.find((node: { question: string }) => node.question === '正确片段是否被截断？').id;
  expect(changed.nodes.find((node: { id: string }) => node.id === focusId))
    .toMatchObject({ conclusion: '也可能是模型误用。', status: 'investigating' });
  await expect(page.getByText('也可能是模型误用。', { exact: true }).last()).toBeVisible();
  await page.getByRole('button', { name: '编辑主题', exact: true }).click();
  await page.screenshot({ path: info.outputPath('research-map-inline-desktop.png'), fullPage: true });
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const reasonBox = (await edit.getByLabel('变更理由').boundingBox())!;
  const saveBox = (await edit.getByRole('button', { name: '保存修改' }).boundingBox())!;
  expect(saveBox.y).toBeGreaterThanOrEqual(reasonBox.y + reasonBox.height);
  await page.screenshot({ path: info.outputPath('research-map-inline-narrow.png'), fullPage: true });
  await page.setViewportSize(desktop);
  await expect(page.getByRole('combobox', { name: '自动保存历史' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /查看变更 Diff/ })).toHaveCount(0);
  await page.getByRole('button', { name: /处未提交变更/ }).click();
  await expect(page.getByRole('tab', { name: /^分支与提交/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '全分支 A/B 对比' }).click();
  const left = page.getByRole('combobox', { name: '左侧版本' });
  const right = page.getByRole('combobox', { name: '右侧版本' });
  await expect(left).toHaveAttribute('data-value', baseline.id);
  await expect(right).toHaveAttribute('data-value', 'head:' + task.main_branch_id);
  await page.getByRole('button', { name: '互换', exact: true }).click();
  await expect(right).toHaveAttribute('data-value', baseline.id);
  const adoptionSource = page.getByRole('button', { name: '采纳右侧 →', exact: true });
  await adoptionSource.click();
  const adoption = page.getByRole('dialog', { name: '采纳固定提交的节点' });
  await adoption.getByRole('button', { name: '生成采纳预览' }).click();
  await expect(adoption.getByText('初步假设是截断。', { exact: true })).toBeVisible();
  await adoption.getByLabel('采纳理由').fill('保留原始假设继续验证');
  await adoption.getByRole('button', { name: '确认采纳' }).click();
  await expect(adoption).toHaveCount(0);
  await expect(right).toHaveAttribute('data-value', baseline.id);
  const latest = await (await page.request.get(root)).json();
  expect(latest.revision_id).not.toEqual(changed.revision_id);
  expect(latest.nodes.find((node: { id: string }) => node.id === focusId))
    .toMatchObject({ conclusion: '初步假设是截断。', status: 'needs_review' });
});

test('research focus can lock a stage and preview the approved prompt', async ({ page }) => {
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '阶段方法验收' },
  })).json();
  const created = await page.request.post('/api/research-tasks', { data: {
    operation_id: 'focus-ui', conversation_id: id, goal: '厘清 PRD 整理的真正问题',
  } });
  expect(created.status()).toBe(201);
  const task = await created.json();
  await page.goto('/research/' + task.id);
  await page.getByRole('button', { name: '阶段纠偏与任务偏好' }).click();
  const dialog = page.getByRole('dialog', { name: '阶段纠偏与任务偏好' });
  await expect(dialog.getByRole('button', { name: /助手自动推进/ })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: /调研拆解/ }).click();
  await dialog.getByRole('button', { name: /手动指定并锁定阶段/ }).click();
  await expect(dialog.getByRole('button', { name: /@deep-research$/ })).toHaveCount(0);
  await dialog.getByLabel(/本任务补充指令/).fill('先检查用户交接流程');
  await dialog.getByRole('button', { name: /展开完整提示词/ }).click();
  await expect(dialog.getByText(/【阶段定位：调研拆解/)).toBeVisible();
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[aria-current=step]')).toContainText('调研拆解');
  await page.reload();
  await page.getByRole('button', { name: '阶段纠偏与任务偏好' }).click();
  await expect(dialog.getByRole('button', { name: /调研拆解/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByLabel(/本任务补充指令/)).toHaveValue('先检查用户交接流程');
  await expect(dialog.getByRole('button', { name: /手动指定并锁定阶段/ })).toHaveAttribute('aria-pressed', 'true');
});

test('deleting research with a lost response retries in place and leaves the conversation', async ({ page }) => {
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '删除研发验收' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'delete-browser-task', goal: '保留启动目标的聊天原话' },
  })).json();
  await page.goto('/research');
  await page.getByRole('button', { name: '删除研发任务：保留启动目标的聊天原话' }).click();
  const dialog = page.getByRole('dialog', { name: '删除研发任务？' });
  let first: string;
  await page.route(`**/api/research-tasks/${task.id}/delete`, async (route) => {
    first = route.request().postDataJSON().operation_id;
    expect((await route.fetch()).status()).toBe(200);
    await route.abort('failed');
  }, { times: 1 });
  await dialog.getByRole('button', { name: '删除任务' }).click();
  const retry = page.waitForResponse((response) => response.url().endsWith(`/${task.id}/delete`));
  await dialog.getByRole('button', { name: '重试删除' }).click();
  const response = await retry;
  expect(response.request().postDataJSON().operation_id).toEqual(first!);
  await expect(page.getByRole('link', { name: /保留启动目标的聊天原话/ })).toHaveCount(0);
  await page.goto(`/chat/${id}`);
  await expect(page.getByText('保留启动目标的聊天原话', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '查看研发简报' })).toHaveCount(0);
});

test('existing chat refreshes the live research brief without leaving the pane and retains history', async ({ page }, info) => {
  const created = await page.request.post('/api/conversations', { data: { title: '旧会话验收' } });
  expect(created.status()).toBe(201);
  const { id: conversationId } = await created.json();
  const chatUrl = `/chat/${conversationId}`;
  const queued = await page.request.post(`/api/conversations/${conversationId}/messages`, {
    data: { content: '这条旧聊天应继续显示', request_key: 'research-old-message' },
  });
  expect(queued.status()).toBe(202);
  const oldRun = await queued.json();

  await page.goto(chatUrl);
  await expect(page.getByText('这条旧聊天应继续显示', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '更多设置与材料' }).click();
  await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
  await page.getByRole('textbox', { name: '发送给研发助手的消息' }).fill('改善内部文档问答');
  const started = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/research-task'));
  await page.getByRole('button', { name: '开始研发', exact: true }).click();
  const { initial_run_id: initialRun } = await (await started).json();
  await expect(page.getByText('这条旧聊天应继续显示', { exact: true })).toBeVisible();
  const followUp = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await followUp.fill('下一步想核对失败案例。');
  await page.getByRole('button', { name: '查看研发简报', exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '研发任务' });
  await expect(preview).toContainText('改善内部文档问答');
  await expect(page).toHaveURL(chatUrl);
  await preview.getByRole('tab', { name: '研发地图', exact: true }).click();
  await expect(preview.getByRole('region', { name: '研发地图', exact: true })).toBeVisible();
  await expect(preview.getByRole('link', { name: '分支与提交', exact: false })).toHaveCount(0);
  await page.getByRole('tab', { name: '会话', exact: true }).click();
  await expect(followUp).toHaveValue('下一步想核对失败案例。');
  await page.getByRole('tab', { name: '研发任务', exact: true }).click();
  await preview.getByRole('tab', { name: '进展概览', exact: true }).click();
  await expect(preview.getByText('探索澄清', { exact: true }).last()).toBeVisible();
  await page.screenshot({ path: info.outputPath('chat-research-tab-desktop.png') });
  await preview.getByRole('link', { name: '进入完整工作台' }).click();
  await expect(page.getByRole('heading', { name: '改善内部文档问答' })).toBeVisible();
  await expect(page.locator('[aria-current=step]')).toBeVisible();
  const workbench = new URL(page.url()).pathname;

  const taskPath = workbench.replace('/research/', '/api/research-tasks/');
  const initial = await (await page.request.get(taskPath)).json();
  const revisionsPath = taskPath + '/branches/' + initial.head.branch_id + '/revisions';
  await expect(page.getByRole('button', { name: '编辑简报' })).toHaveCount(0);
  const retired = await page.request.post(revisionsPath, { data: {} });
  expect(retired.status()).toBe(409);
  expect((await retired.json()).code).toBe('brief_edit_in_chat');
  expect((await page.request.post(`/api/__offline/exec16/${oldRun.id}/start`)).ok()).toBeTruthy();
  expect((await page.request.post(`/api/__offline/exec16/${oldRun.id}/finish`)).ok()).toBeTruthy();
  expect((await page.request.post(`/api/__offline/exec16/${initialRun}/start`)).ok()).toBeTruthy();
  expect((await page.request.post(`/api/__offline/exec16/${initialRun}/finish`)).ok()).toBeTruthy();
  const updated = await page.request.post(`/api/conversations/${conversationId}/messages`, {
    data: { content: '请调整范围并记录结论', request_key: crypto.randomUUID() },
  });
  expect(updated.status()).toBe(202);
  const run = await updated.json();
  await page.goto(chatUrl);
  await page.getByRole('button', { name: '查看研发简报', exact: true }).click();
  await expect(preview).toContainText('改善内部文档问答');
  expect((await page.request.post(`/api/__offline/exec18/research-focus/${run.id}`, {
    data: { goal: '改善工程文档问答', scope: '仅覆盖工程文档', key_decisions: '先核对召回丢失位置' },
  })).ok()).toBeTruthy();
  await expect(preview.getByText('改善工程文档问答', { exact: true })).toBeVisible();
  await preview.getByRole('button', { name: '查看 #1 初始引子' }).click();
  await expect(preview.getByText('#1 初始启动引子')).toBeVisible();
  await preview.getByRole('button', { name: /范围、约束与验收口径/ }).click();
  await expect(preview.getByText('仅覆盖工程文档', { exact: true })).toBeVisible();
  expect((await page.request.post(`/api/runs/${run.id}/cancel`, { data: {} })).ok()).toBeTruthy();
  expect((await page.request.post(`/api/__offline/exec16-cleanup/${conversationId}`)).ok()).toBeTruthy();
  await page.goto(workbench);
  await page.getByRole('tab', { name: /^研究地图/ }).click();
  const revisions = await (await page.request.get(revisionsPath)).json();
  const fixed = revisions.items.find((item: { number: number }) => item.number === 1).id;
  await page.goto(workbench + '?tab=map&revision=' + encodeURIComponent(fixed));
  await expect(page.getByText(/冻结研究地图快照/)).toBeVisible();
  await page.getByRole('link', { name: '查看固定简报' }).click();
  await expect(page.getByRole('heading', { name: '固定修订 1' })).toBeVisible();
  await expect(page.getByText('仅覆盖工程文档', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: '返回研发简报' }).click();
  await page.getByRole('button', { name: /范围、约束与验收口径/ }).click();
  await expect(page.getByText('仅覆盖工程文档', { exact: true })).toBeVisible();
  await page.screenshot({
    path: info.outputPath('research-brief-desktop.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 900 });
  await expect(page.getByRole('button', { name: '分支会话' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: info.outputPath('research-brief-mobile.png'),
    fullPage: true,
  });
});

test('concurrent activation keeps the typed goal and offers the saved brief', async ({ page }) => {
  const created = await page.request.post('/api/conversations', { data: { title: '并发启用' } });
  const { id } = await created.json();
  await page.goto(`/chat/${id}`);
  await page.getByRole('button', { name: '更多设置与材料' }).click();
  await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await input.fill('当前输入暂时保留');
  const elsewhere = await page.request.post('/api/research-tasks', {
    data: { operation_id: 'another-client', conversation_id: id, goal: '另一个页面的研发目标' },
  });
  expect(elsewhere.status()).toBe(201);
  await page.getByRole('button', { name: '开始研发', exact: true }).click();
  await expect(page.getByText('该会话已启用研发，请打开已有简报。', { exact: false })).toBeVisible();
  await expect(input).toHaveValue('当前输入暂时保留');
  await page.getByRole('button', { name: '查看研发简报', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: '研发任务' })).toContainText('另一个页面的研发目标');
});

test('new chat starts research once despite a lost response, then pauses, resumes, and cancels', async ({ page, request }, info) => {
  const goal = '核对接口文档遗漏的约束';
  await page.goto('/?draft=new');
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  const plus = page.getByRole('button', { name: '更多设置与材料', exact: true });
  await input.fill(goal);
  await plus.click();
  await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
  await page.getByRole('button', { name: '关闭研发模式' }).click();
  await expect(input).toHaveValue(goal);
  await expect(page.locator('.recent').getByRole('link', { name: goal, exact: true })).toHaveCount(0);
  await plus.click();
  await page.getByRole('menuitem', { name: '研发模式', exact: true }).click();
  let submissions = 0;
  await page.route('**/api/conversations/*/research-task', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    submissions += 1;
    const result = await route.fetch();
    expect(result.status()).toBe(201);
    await route.abort('failed');
  });
  await page.getByRole('button', { name: '开始研发', exact: true }).click();
  await expect.poll(() => submissions).toBe(1);
  await page.reload();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  expect(submissions).toBe(1);
  const conversation = new URL(page.url()).pathname.split('/').at(-1);
  const bar = page.getByRole('region', { name: '当前研发任务' });
  await expect(bar.getByRole('status')).toContainText('待推进');
  await expect(page.locator('.recent').getByRole('link', { name: goal, exact: true })).toBeVisible();
  await expect(page.locator('.message.user')).toHaveCount(1);
  await bar.getByRole('button', { name: '更多研发操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '暂停研发', exact: true }).click();
  await expect(bar.getByRole('status')).toContainText('已暂停');
  await page.reload();
  await expect(bar.getByRole('status')).toContainText('已暂停');
  await bar.getByRole('button', { name: '继续', exact: true }).click();
  await expect(bar.getByRole('status')).toContainText('待推进');
  await bar.getByRole('button', { name: '更多研发操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '取消任务', exact: true }).click();
  await page.getByRole('dialog', { name: '取消研发任务？' }).getByRole('button', { name: '确认取消任务' }).click();
  await expect(bar.getByRole('status')).toContainText('已取消');
  const task = await (await request.get(`/api/conversations/${conversation}/research-task`)).json();
  expect(task.status).toBe('closed');
  await bar.getByRole('button', { name: '查看研发简报' }).click();
  await expect(page.getByRole('tabpanel', { name: '研发任务' })).toContainText(goal);
  await page.getByRole('button', { name: '关闭研发任务标签' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bar).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('research-controls-mobile.png') });
});
