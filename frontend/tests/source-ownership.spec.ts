import { expect, test } from '@playwright/test';

test('无消息的会话就地导入保留未发送输入和材料归属', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const created = await request.post('/api/conversations', { data: { title: '未发送的材料会话' } });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  await page.goto(`/chat/${id}`);
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await input.fill('这段文字尚未发送');
  await page.getByRole('button', { name: '更多设置与材料', exact: true }).click();
  await page.getByRole('menuitem', { name: '文件和文件夹' }).click();
  await page.getByRole('button', { name: '导入材料', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '导入材料到本会话' });
  await importer.getByRole('button', { name: '粘贴文本', exact: true }).click();
  await importer.getByLabel('新材料标题').fill('导入前尚未发送');
  await importer.getByLabel('新材料内容').fill('# 新会话附件\n\n仅属于本会话。');
  const saved = page.waitForResponse((response) =>
    response.url().endsWith('/api/sources/text') && response.request().method() === 'POST',
  );
  await importer.getByRole('button', { name: '保存并关联', exact: true }).click();
  const imported = await saved;
  expect(imported.ok()).toBe(true);
  expect(imported.request().postDataJSON().conversation_id).toBe(id);
  const material = await imported.json();
  expect((await (await request.get(`/api/sources?conversation_id=${id}`)).json())
    .some((item: { id: string }) => item.id === material.id)).toBe(true);
  expect((await (await request.get('/api/sources')).json())
    .some((item: { id: string }) => item.id === material.id)).toBe(false);
  expect(await (await request.get(`/api/conversations/${id}/messages`)).json()).toEqual([]);
  const picker = page.getByRole('dialog', { name: '文件和文件夹' });
  await expect(picker.getByRole('checkbox', { name: /导入前尚未发送/ })).toBeChecked();
  await picker.getByRole('button', { name: '确定（1）' }).click();
  await expect(page).toHaveURL((url) => url.pathname === `/chat/${id}`);
  await expect(page.getByRole('button', { name: '1 份材料' })).toBeVisible();
  await page.reload();
  await expect(input).toHaveValue('这段文字尚未发送');
  await expect(page.getByRole('button', { name: '1 份材料' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('会话材料独立保存后跨会话可用，原正文身份保持', async ({ page, request }) => {
  const conversation = await (await request.post('/api/conversations', { data: { title: '归属验收' } })).json();
  const source = await (await request.post('/api/sources/text', { data: {
    title: '本次讨论附件', content: '# 会话正文\n\n这份内容可以独立保留。', conversation_id: conversation.id,
  } })).json();
  await page.goto('/sources');
  await expect(page.getByRole('heading', { name: '材料与来源', exact: true })).toBeVisible();
  await expect(page.getByText('本次讨论附件', { exact: true })).toHaveCount(0);
  await page.goto(`/chat/${conversation.id}`);
  await page.getByRole('button', { name: '更多设置与材料', exact: true }).click();
  await page.getByRole('menuitem', { name: '文件和文件夹' }).click();
  await expect(page.getByRole('dialog', { name: '文件和文件夹' })
    .getByRole('checkbox', { name: /本次讨论附件/ })).toBeVisible();
  await page.goto(`/sources?conversation_id=${conversation.id}`);
  await expect(page.getByRole('heading', { name: '会话材料', exact: true })).toBeVisible();
  const sourceCard = page.getByRole('article', { name: '本次讨论附件', exact: true });
  await expect(sourceCard).toBeVisible();
  await sourceCard.getByRole('button', { name: '保存到材料库', exact: true }).click();
  await expect(sourceCard.getByText('已独立保留', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '查看材料库', exact: true }).click();
  await expect(page.getByRole('heading', { name: '材料与来源', exact: true })).toBeVisible();
  await sourceCard.getByRole('link', { name: '查看原文', exact: true }).click();
  await expect(page.getByRole('heading', { name: '会话正文', exact: true })).toBeVisible();
  expect((await (await request.get(`/api/sources/${source.id}`)).json()).version_id).toBe(source.version_id);
  const other = await (await request.post('/api/conversations', { data: { title: '另一个会话可用' } })).json();
  await page.goto(`/chat/${other.id}`);
  await page.getByRole('button', { name: '更多设置与材料', exact: true }).click();
  await page.getByRole('menuitem', { name: '文件和文件夹' }).click();
  await expect(page.getByRole('dialog', { name: '文件和文件夹' })
    .getByRole('checkbox', { name: /本次讨论附件/ })).toBeVisible();
});
