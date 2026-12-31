import { chooseSelect } from './choose-select';
import { test, expect } from '@playwright/test';

test('context usage comes from the conversation request and remains readable on narrow screens', async ({
  page,
}, info) => {
  const runs = await (await page.request.get('/api/runs')).json();
  const run = runs.find((item: { task: string }) => item.task === '整理共享预算规则，先预览');
  await page.goto(`/chat/${run.conversation_id}`);
  const usage = await (await page.request.get(`/api/conversations/${run.conversation_id}/context-usage`)).json();
  expect(usage.input_tokens).toBe(131072);
  expect(usage.percentage).toBe(Math.round(100 * usage.input_tokens / usage.working_window));
  expect(usage.summary_trigger_tokens).toBe(Math.floor(usage.working_window * 0.9));
  const label = '上下文 ' + usage.percentage + '%';
  await page.getByRole('button',{name:label,exact:true}).click();
  await expect(page.getByTitle(`131,072 / ${usage.working_window.toLocaleString('en-US')} tokens（供应商用量）`)).toBeVisible();
  await expect(page.getByText(new RegExp((usage.summary_trigger_tokens / 1000).toFixed(1)+'k.*时自动压缩'))).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await page.locator('.context-usage-details').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: info.outputPath('context-usage-mobile.png'),
  });
  const fresh = await (
    await page.request.post('/api/conversations', { data: { title: '独立上下文占比' } })
  ).json();
  await page.goto(`/chat/${fresh.id}`);
  await expect(page.locator('button[aria-label="上下文 —"]')).toBeVisible();
  await page.locator('button[aria-label="上下文 —"]').click();
  await expect(page.getByText('尚无模型输入记录，发送消息后自动更新。', { exact: true })).toBeVisible();
  await expect(page.getByText(label, { exact: true })).toHaveCount(0);
});

test('preferences persist edits, revocation and revision history through reload', async ({
  page,
}) => {
  await page.goto('/preferences');
  await page.getByRole('button',{name:'新增记忆',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'新增长期记忆'});
  await chooseSelect(dialog.getByLabel('展示类别'), 'memory-category-preference');
  await dialog.getByLabel('记忆内容').fill('浏览器检查：解释新概念时先给一个具体例子。');
  const created = page.waitForResponse(r => r.url().endsWith('/api/memories') && r.request().method()==='POST');
  await dialog.getByRole('button',{name:'保存新增'}).click();
  const memory = await (await created).json();
  const text = '解释新概念时先给例子，再讨论边界。';
  const card = page.locator('article').filter({hasText: /浏览器检查：解释新概念|解释新概念时先给例子/});
  for (const label of ['表达偏好','已生效','用户画像']) await expect(card).toContainText(label);
  await card.getByRole('button',{name:'编辑',exact:true}).click();
  const field = card.getByLabel('记忆正文 '+memory.id);
  await field.fill(text);
  const update = page.waitForResponse(r => r.url().endsWith('/api/memories/'+memory.id) && r.request().method()==='PATCH');
  await card.getByRole('button',{name:'保存修改'}).click();
  expect((await update).request().postDataJSON().expected_revision).toBe(1);
  expect((await (await page.request.get('/api/memories/'+memory.id)).json()).revision).toBe(2);
  await page.reload();
  await expect(card.getByText(text,{exact:true})).toBeVisible();
  await card.getByRole('button',{name:'更多操作'}).click();
  await card.getByRole('button',{name:'停用',exact:true}).click();
  for (const label of ['表达偏好','已停用','用户画像']) await expect(card).toContainText(label);
  if (!await card.getByText('移入回收站').isVisible()) await card.getByRole('button',{name:'更多操作'}).click();
  await card.getByRole('button',{name:'移入回收站'}).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('tab',{name:/回收站/}).click();
  for (const label of ['表达偏好','回收站','用户画像']) await expect(card).toContainText(label);
  await expect(card.getByRole('button',{name:'编辑',exact:true})).toHaveCount(0);
  await expect(field).toHaveCount(0);
  await card.getByRole('button',{name:'来源与修订'}).click();
  await expect(card.getByText(/修订 r2 · 已生效/)).toContainText(text);
});

test('new MCP discovery does not grant automatic permission', async ({ page }) => {
  test.setTimeout(60000);
  await page.goto('/mcp');
  await page.getByRole('button', { name: '导入 MCP 配置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '导入 MCP 配置' });
  await dialog.getByLabel('配置 JSON', { exact: true }).fill(
    JSON.stringify({
      name: '浏览器协议夹具',
      transport: 'stdio',
      command: '/workspace/.venv/bin/python',
      args: ['/workspace/tests/fixtures/mcp_probe.py'],
    }),
  );
  await dialog.getByRole('button', { name: '检查配置' }).click();
  await dialog.getByRole('button', { name: '确认导入候选' }).click();
  await expect(page.getByRole('heading', { name: '浏览器协议夹具' })).toBeVisible();
  // 其他用例可以已经登记自己的连接；只管理本例新建的那一份。
  const card = page.getByRole('region', { name: '候选：浏览器协议夹具', exact: true });
  await card.getByRole('button', { name: '测试连接并发现工具' }).click();
  await expect(card.getByLabel(/调用许可/)).toHaveText('禁止调用', { timeout: 45000 });
  await chooseSelect(card.getByLabel(/调用许可/), 'read');
  await card.getByRole('checkbox', { name: '应用后启用连接' }).check();
  await card.getByRole('button', { name: '应用此候选配置' }).click();
  const active = page.getByRole('region', { name: '连接：浏览器协议夹具', exact: true });
  await expect(active.getByRole('button', { name: '停用连接', exact: true })).toBeVisible();
  await page.reload();
  await expect(active.getByLabel('调用许可')).toHaveText('已审查无副作用，允许自动调用');
  const exported = await page.request.get(
    (await active.getByRole('link', { name: '导出非秘密配置' }).getAttribute('href'))!,
  );
  const body = await exported.json();
  expect(body.config.command).toBe('/workspace/.venv/bin/python');
  expect(body.permissions).toBeUndefined();
  await active.getByRole('button', { name: '停用连接', exact: true }).click();
  await expect(active.getByRole('button', { name: '启用连接', exact: true })).toBeVisible();
});

test('long run history can reach the final event and export every page', async ({ page }) => {
  const runs = await (await page.request.get('/api/runs')).json();
  const run = runs.find((item: { task: string }) => item.task === '整理共享预算规则，先预览');
  await page.goto(`/runs/${run.id}`);
  await page.getByRole('button', { name: '展开排障详情' }).click();
  await expect(page.getByRole('heading', {name:'模型调用（1 次）'})).toBeVisible();
  await expect(page.getByRole('link',{name:'查看原文 →'})).toBeVisible();
  await expect(page.getByText(/底层事件流|下一页事件|上一页事件/)).toHaveCount(0);
  await expect(page.getByRole('link',{name:'导出诊断 JSON'})).toHaveAttribute('href',`/api/runs/${run.id}/export`);
  const exported = await (await page.request.get(`/api/runs/${run.id}/export`)).json();
  // 1004 条原有事件与真实读取材料生成的 1 条 source_read 必须一并完整导出。
  expect(exported.events.filter((event: {kind:string}) => event.kind !== 'source_read')).toHaveLength(1004);
  expect(exported.events[2]).toMatchObject({sequence:3,kind:'source_read'});
  expect(exported.events).toHaveLength(1005);
  expect(exported.event_page).toMatchObject({total:1005,next_after:null});
  expect(exported.events.map((event: {sequence:number}) => event.sequence)).toEqual(Array.from({length:1005},(_,i)=>i+1));
  expect(exported.events.at(-1).kind).toBe('finished');
});

test('development reports and cumulative usage are absent from the product', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: '评估报告', exact: true })).toHaveCount(0);
  await expect(page.getByText(/累计模型请求|无累计上限/)).toHaveCount(0);
  const settings = await (await page.request.get('/api/settings')).json();
  expect(settings).not.toHaveProperty('usage');
  expect((await page.request.get('/api/evaluations')).status()).toBe(404);
  await page.goto('/evaluations');
  await expect(page.getByText('页面不存在。', { exact: false })).toBeVisible();
});

test('PDF upload becomes a durable material job and invalid web URLs retain feedback', async ({
  page,
}) => {
  await page.goto('about:blank');
  await page.setContent('<p>Browser fixture: persistent materials, budget 80.</p>');
  const pdf = await page.pdf({ format: 'A4' });
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  await page
    .getByLabel('上传材料文件')
    .setInputFiles({ name: 'browser.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(page).toHaveURL(/\/runs\/[a-f0-9-]+$/);
  await expect(page.getByText('排队中', { exact: true })).toBeVisible();
  await expect(page.getByText('材料下载与解析不调用大模型', { exact: false })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '停止本次任务' }).click();
  await expect(page.getByText('已取消', { exact: true })).toBeVisible();
  await expect(page.getByText('模型请求总上限', { exact: true })).toHaveCount(0);
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  await chooseSelect(page.getByRole('combobox', { name: '来源', exact: true }), 'url');
  await page.getByLabel('网页地址').fill('file:///etc/passwd');
  await page.getByRole('button', { name: '开始导入网页' }).click();
  await expect(page.getByRole('alert')).toContainText('public HTTP');
  await expect(page.getByLabel('网页地址')).toHaveValue('file:///etc/passwd');
});

test('import material, preview its text, and retain validation errors', async ({ page }) => {
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  await chooseSelect(page.getByRole('combobox', { name: '来源', exact: true }), 'text');
  await page.getByLabel('材料标题').fill('浏览器导入材料');
  await page.getByLabel('材料内容').fill('这份材料来自浏览器端导入，可定位到实际片段。');
  await page.getByRole('button', { name: '保存材料' }).click();
  await expect(page).toHaveURL(/\/sources\/[a-f0-9-]+$/);
  await expect(page.locator('.document-reader')).toContainText('可定位到实际片段');
  await page.reload();
  await expect(page.getByRole('heading', { name: '浏览器导入材料' })).toBeVisible();
  await page.goto('/sources');
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  await page
    .getByLabel('上传材料文件')
    .setInputFiles({ name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from([255]) });
  await expect(page.getByRole('alert')).toContainText('UTF-8');
});

test('review, publish, read evidence, edit, and reopen a historical version', async ({ page }, info) => {
  await page.goto('/changes');
  await page.getByRole('article').filter({hasText:'Agent 共享预算规则'}).getByRole('link',{name:/审阅草稿/}).click();
  await expect(
    page.locator('.markdown').getByText('主任务和子任务不能分别领取整套额度。', { exact: false }),
  ).toBeVisible();
  await page.getByRole('button', { name: '确认并发布' }).click();
  await expect(page.getByText('已发布', { exact: true })).toBeVisible();
  await page.goto('/knowledge');
  await page.getByRole('link', { name: /Agent 共享预算规则/ }).click();
  const articleUrl = page.url();
  await page.getByRole('link', { name: '预算规则原始材料' }).click();
  const viewer = page.getByRole('region', { name: '资料查看器' });
  await expect(viewer).toContainText('重试也计入');
  const full = viewer.getByRole('link', { name: '全屏打开' });
  await expect(full).toHaveAttribute('href', /\/sources\/[^?]+\?version=/);
  await full.click();
  await expect(page).toHaveURL(/\/sources\/[^?]+\?version=/);
  await expect(page.locator('.document-reader')).toContainText('重试也计入');
  await page.goBack();
  await expect(page).toHaveURL(articleUrl);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByLabel('Markdown 正文');
  await editor.fill((await editor.inputValue()) + '\n\n补充：预算由程序强制检查。');
  await page.getByRole('button', { name: '保存新版本' }).click();
  await expect(page.getByText('补充：预算由程序强制检查。', { exact: true })).toBeVisible();
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '版本历史' }).click();
  await chooseSelect(page.getByLabel('文章历史版本'), { label: 'v1' });
  await expect(page.getByText('正在查看历史版本。', { exact: false })).toBeVisible();
  await expect(page.getByText('补充：预算由程序强制检查。', { exact: true })).toHaveCount(0);
  await page.screenshot({
    path: info.outputPath('browser-knowledge.png'),
    fullPage: true,
  });
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '恢复为此版本' }).click();
  await expect(page).toHaveURL(/\/knowledge\/reviews\/[a-f0-9-]+$/);
  await expect(page.locator('.markdown').last()).not.toContainText('补充：预算由程序强制检查。');
  await page.getByRole('button', { name: '确认并发布' }).click();
  await expect(page.getByText('已发布', { exact: true })).toBeVisible();
  await page.goto(articleUrl);
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '版本历史' }).click();
  await expect(page.getByLabel('文章历史版本')).toHaveText('v3 · 当前版本');
  await page.getByRole('button', { name: '关闭文章版本历史' }).click();
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '归档文章' }).click();
  await page.getByRole('button', { name: '确认并发布' }).click();
  await expect(page.getByText('已发布', { exact: true })).toBeVisible();
  await page.goto('/knowledge');
  await expect(page.getByRole('link', { name: /Agent 共享预算规则/ })).toHaveCount(0);
  await page.getByRole('checkbox', { name: '含归档' }).check();
  await page.getByRole('link', { name: /Agent 共享预算规则/ }).click();
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '恢复为此版本' }).click();
  await page.getByRole('button', { name: '确认并发布' }).click();
  await expect(page.getByText('已发布', { exact: true })).toBeVisible();
  await page.goto(articleUrl);
  await page.getByRole('button',{name:'更多操作',exact:true}).click();
  await page.getByRole('button', { name: '版本历史' }).click();
  await expect(page.getByLabel('文章历史版本')).toHaveText('v5 · 当前版本');
});

test('queued chat survives refresh and can be cancelled and explicitly resumed', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('发送给研发助手的消息').fill('请梳理知识库已有主题');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page).toHaveURL(/\/chat\//);
  await expect(page.locator('.message.user')).toContainText('请梳理知识库已有主题');
  await page.reload();
  await expect(page.locator('.message.user')).toHaveCount(1);
  await page.goto('/system?tab=runs&view=active');
  await page.getByRole('article').filter({hasText:'请梳理知识库已有主题'}).getByRole('link',{name:'查看详情'}).click();
  await page.getByRole('button', {name:'停止本次任务'}).click();
  await expect(page.getByText('已取消', { exact: true })).toBeVisible();
  await page.getByRole('link',{name:'回到对话'}).click();
  await page.getByRole('link', { name: '任务详情', exact: true }).click();
  await page.getByRole('button', { name: '确认恢复任务' }).click();
  await expect(page.getByText('排队中', { exact: true })).toBeVisible();
  await expect(page.getByText('确认恢复任务', { exact: true })).toHaveCount(0);
});

test('preserved context is visible and can be paged without losing the run link', async ({
  page,
}) => {
  // 本例自己建立跨页条件，不能假定其他场景结束后种子仍位于最新20条里。
  const padding = await (
    await page.request.post('/api/conversations', {
      data: { title: '运行列表分页夹具' },
    })
  ).json();
  for (let index = 0; index < 21; index++) {
    const response = await page.request.post(`/api/conversations/${padding.id}/messages`, {
      data: { content: `分页填充 ${index}`, request_key: crypto.randomUUID() },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto('/runs?view=all');
  const target = page.getByRole('article').filter({ hasText: '整理共享预算规则' })
    .getByRole('link', { name: '查看详情', exact: true });
  const more = page.getByRole('button', { name: '加载更多运行', exact: true });
  const rows = page.getByRole('article');
  await expect(more).toBeVisible();
  await expect(target).toHaveCount(0);
  for (let index = 0; index < 5 && !(await target.count()); index++) {
    const before = await rows.count();
    await more.click();
    await expect.poll(() => rows.count()).toBeGreaterThan(before);
  }
  await target.click();
  await page.getByRole('button', { name: '展开排障详情' }).click();
  await page.getByRole('list', { name: '运行资料列表' }).getByRole('listitem').filter({ hasText: '运行产物' })
    .getByRole('link', { name: '查看原文 →' }).click();
  await expect(page.locator('.source-text')).toContainText('分页原文证据');
  await page.getByRole('button', { name: '下一段' }).click();
  await expect(page.getByText(/字符 6000/)).toBeVisible();
  await expect(page.getByRole('button', { name: '下一段' })).toBeDisabled();
  await page.getByRole('link', { name: '返回运行详情', exact: false }).click();
  await expect(page.getByRole('heading', { name: '任务详情', exact: true })).toBeVisible();
});

test('empty search, failed request, and narrow viewport have usable states', async ({ page }, info) => {
  await page.goto('/knowledge');
  // 使用单个不在材料中的标识符，避免中文 OR 词法检索命中“的”等共有词。
  await page.getByLabel('检索知识库').fill('ZXQJ92746NONEXISTENT');
  await page.getByRole('button', { name: '检索', exact: true }).click();
  await expect(page.getByRole('heading', { name: '没有找到匹配的知识' })).toBeVisible();
  await page.context().setOffline(true);
  await page.getByLabel('检索知识库').fill('模拟网络不可用');
  await page.getByRole('button', { name: '检索', exact: true }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await page.context().setOffline(false);
  await expect(page.getByRole('heading', { name: '没有找到匹配的知识' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath('browser-mobile.png'), fullPage: true });
});
