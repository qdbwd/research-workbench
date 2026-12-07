import { expect, test } from '@playwright/test';
import { openConversationActions } from './conversation-actions';

const SHOT_DIR = process.env.KNOWLEDGEOPS_SCREENSHOT_DIR ?? '../artifacts/verification/exec20/round2';

test('删除预览明确说明只清会话记录并完整保留材料库与草稿', async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  const seeded = await (await request.post('/api/__offline/lifecycle-seed?temporary=true')).json();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/chat/${seeded.id}`);
  await openConversationActions(page, seeded.id);
  await page.getByRole('menuitem', { name: '永久删除', exact: true }).click();
  await expect(page.getByText(/删除后，本会话的聊天记录和执行过程无法恢复/)).toBeVisible();
  await expect(page.getByText(/知识库文档与草稿、材料库、交付文件、研发任务与长期记忆均不受影响/)).toBeVisible();
  await expect(page.getByText(/独占临时材料/)).toHaveCount(0);
  await page.screenshot({ path: `${SHOT_DIR}/conversation-delete-1440.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('dialog', { name: '删除会话' })).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/conversation-delete-390.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: '确认删除会话' }).click();
  await expect(page).toHaveURL('/');
  expect(await (await request.post(`/api/__offline/lifecycle/${seeded.id}`)).json()).toMatchObject({
    status: 'completed',
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // 三层存储隔离：普通会话删除绝不删除聊天导入的 L1 材料与未发布草稿
  expect((await request.get(`/api/sources/${seeded.temporary_source_id}`)).status()).toBe(200);
  expect((await request.get(`/api/changesets/${seeded.temporary_draft_id}`)).status()).toBe(200);
});

test('chat deletion survives navigation and preserves independent source and draft', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const seeded = await page.request.post('/api/__offline/lifecycle-seed');
  expect(seeded.ok()).toBe(true);
  const chat = await seeded.json();
  const sources = await (await page.request.get('/api/sources')).json();
  const changes = await (await page.request.get('/api/changesets')).json();
  await page.goto(`/chat/${chat.id}`);
  await openConversationActions(page, chat.id);
  await page.getByRole('menuitem', { name: '永久删除', exact: true }).click();
  await expect(page.getByText(/不受影响/)).toBeVisible();
  await page.screenshot({ path: info.outputPath('deletion-preview.png'), fullPage: true });
  await page.getByRole('button', { name: '确认删除会话' }).click();
  await expect(page).toHaveURL('/');
  expect((await page.request.get(`/api/conversations/${chat.id}/messages`)).status()).toBe(404);
  await page.reload();
  await expect(page).toHaveURL('/');
  const completed = await (await page.request.post(`/api/__offline/lifecycle/${chat.id}`)).json();
  expect(completed).toMatchObject({ status: 'completed' });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await (await page.request.get('/api/sources')).json()).toEqual(sources);
  expect(await (await page.request.get('/api/changesets')).json()).toEqual(changes);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: info.outputPath('deletion-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(errors).toEqual([]);
});

test('unknown external execution blocks deletion without cancellation', async ({ page }) => {
  const chat = await (
    await page.request.post('/api/conversations', { data: { title: '待执行保护' } })
  ).json();
  const run = await (
    await page.request.post(`/api/conversations/${chat.id}/messages`, {
      data: { content: '等待执行的任务', request_key: crypto.randomUUID() },
    })
  ).json();
  expect((await page.request.post(`/api/__offline/exec18/unknown/${run.id}`)).ok()).toBeTruthy();
  await page.goto(`/chat/${chat.id}`);
  await openConversationActions(page, chat.id);
  await page.getByRole('menuitem', { name: '永久删除', exact: true }).click();
  await expect(page.getByText('当前不能删除', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '重新预览' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '确认删除会话' })).toBeDisabled();
  expect((await (await page.request.get(`/api/runs/${run.id}`)).json()).status).toBe('queued');
});
