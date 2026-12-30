import { expect, test } from '@playwright/test';

test('materials stay out of recent chats until a message, and right-click rename persists', async ({
  page,
  request,
}, info) => {
  await page.goto('/');
  const message = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  const title = `新的实际聊天-${Date.now()}`;
  const initialPath = new URL(page.url()).pathname;
  await message.fill(title);
  await page.getByRole('button', { name: '更多设置与材料', exact: true }).click();
  await page.getByRole('menuitem', { name: '文件和文件夹' }).click();
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '导入材料', exact: true });
  await expect(importer).toBeVisible();
  await importer.getByRole('button', { name: '粘贴文本' }).click();
  await importer.getByLabel('新材料标题').fill('尚未聊天的材料');
  await importer.getByLabel('新材料内容').fill('浏览器验证的文本，不调用模型。');
  const imported = page.waitForResponse((response) =>
    response.url().endsWith('/api/sources/text') && response.request().method() === 'POST',
  );
  await importer.getByRole('button', { name: '保存到材料库' }).click();
  const savedMaterial = await imported;
  expect(savedMaterial.ok()).toBe(true);
  const { id: materialId } = await savedMaterial.json();
  const picker = page.getByRole('dialog', { name: '文件和文件夹' });
  await expect(picker.getByRole('status')).toContainText('已保存并勾选「尚未聊天的材料」');
  await picker.getByRole('button', { name: '确定（1）' }).click();
  await expect(page).toHaveURL((url) => url.pathname === initialPath);
  const beforeSending = await (await request.get('/api/conversations')).json();
  expect(
    beforeSending.some((row: { title: string }) => row.title === title),
  ).toBe(false);
  await expect(message).toHaveValue(title);
  const submission = page.waitForResponse((response) =>
    /\/api\/conversations\/[^/]+\/messages$/.test(response.url()) &&
    response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const submitted = await submission;
  expect(submitted.ok()).toBe(true);
  expect(submitted.request().postDataJSON().source_ids).toContain(materialId);
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const id = new URL(page.url()).pathname.split('/').pop();
  expect(beforeSending.some((row: { id: string }) => row.id === id)).toBe(false);
  const recent = page.locator('.recent');
  await expect(recent.getByRole('link', { name: title, exact: true })).toBeVisible();
  await recent.getByRole('link', { name: title, exact: true }).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '永久删除' })).toBeVisible();
  await page.getByRole('menuitem', { name: '重命名' }).click();
  await page.getByLabel('会话名称').fill('');
  await expect(page.getByRole('button', { name: '保存名称' })).toBeDisabled();
  await page.getByLabel('会话名称').fill('手动命名的会话');
  await page.getByRole('button', { name: '保存名称' }).click();
  await expect(recent.getByRole('link', { name: '手动命名的会话', exact: true })).toBeVisible();
  await page.reload();
  await expect(recent.getByRole('link', { name: '手动命名的会话', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '最近对话', exact: true }).click();
  await page
    .locator('.mobile-conversations')
    .getByRole('button', { name: '会话“手动命名的会话”的选项' })
    .click();
  await expect(page.getByRole('menuitem', { name: '重命名' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '永久删除' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('rename-menu-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('forks a visible answer and restores the branch from the archived drawer', async ({ page, request }, info) => {
  const seed = await request.post('/api/__offline/task-details-seed');
  expect(seed.ok(), await seed.text()).toBe(true);
  const { conversation_id: source } = await seed.json();
  const original = await (await request.get('/api/conversations/' + source + '/messages')).json();
  const sourcePath = '/chat/' + source;
  await page.goto(sourcePath);
  await expect(page.getByText('笔记及草稿已经保存。')).toBeVisible();
  await page.getByRole('button', { name: '分支到新聊天' }).click();
  await expect(page).not.toHaveURL(sourcePath);
  const branch = new URL(page.url()).pathname.split('/').pop();
  const copied = await (await request.get('/api/conversations/' + branch + '/messages')).json();
  expect(copied.map(({ role, content }: { role: string; content: string }) => [role, content])).toEqual(
    original.map(({ role, content }: { role: string; content: string }) => [role, content]),
  );
  const sidebar = page.getByRole('region', { name: '最近对话' });
  const title = '任务摘要与按需诊断（分支）';
  const row = sidebar.getByRole('link', { name: title, exact: true }).locator('..');
  await row.hover();
  await row.getByRole('button', { name: '归档会话' }).click();
  await expect(page.getByText('该会话已归档，当前仅支持只读浏览')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给研发助手的消息' })).toHaveCount(0);
  await sidebar.getByRole('button', { name: /^已归档/ }).click();
  const archived = sidebar.getByRole('region', { name: '已归档会话' });
  await expect(archived.getByRole('link', { name: title, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('archived-branch-desktop.png'), fullPage: true });
  const archivedRow = archived.getByRole('link', { name: title, exact: true }).locator('..');
  await archivedRow.hover();
  await archivedRow.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeEditable();
  await expect(archived.getByRole('link', { name: title, exact: true })).toHaveCount(0);
});

test('knowledge owns review navigation and old review links still work', async ({
  page,
  request,
}, info) => {
  const seed = await request.post('/api/__offline/task-details-seed');
  expect(seed.ok(), await seed.text()).toBe(true);
  const seeded = await seed.json();
  const summary = await (await request.get(`/api/runs/${seeded.run_id}/summary`)).json();
  const draft = summary.drafts[0];
  await page.goto('/knowledge');
  await page.getByRole('link', { name: '草稿与审阅', exact: true }).click();
  await expect(page).toHaveURL('/knowledge/reviews');
  await expect(page.getByRole('combobox', { name: '审阅状态' })).toHaveText('待审草稿');
  await page.locator(`a[href="/knowledge/reviews/${draft.id}"]`).click();
  await expect(page).toHaveURL(`/knowledge/reviews/${draft.id}`);
  await expect(page.getByRole('heading', { name: '审阅知识变更' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('knowledge-review.png'), fullPage: true });
  await page.goto(`/changes/${draft.id}`);
  await expect(page).toHaveURL(`/knowledge/reviews/${draft.id}`);
  await expect(
    page.getByRole('navigation', { name: '管理' }).getByRole('link', { name: '运行记录' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('navigation', { name: '管理' }).getByRole('link', { name: '系统与维护' }),
  ).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: '主要功能' }).getByRole('link', { name: '变更与运行' }),
  ).toHaveCount(0);
});
