import { expect, test, type Page } from '@playwright/test';
import { chooseSelect } from './choose-select';

const widths = [1440, 390] as const;

async function resize(page: Page, width: typeof widths[number]) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
}

async function capture(page: Page, name: string, width: typeof widths[number]) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `../artifacts/verification/exec12/screenshots/${name}-${width}.png`,
    fullPage: true, animations: 'disabled' });
}

test('resumes the exact paused generation by Enter and keeps knowledge controls in a separate dialog', async ({ page }) => {
  const chat = await (await page.request.post('/api/conversations', { data: { title: '支付网关评审会话' } })).json();
  const messagePath = `/api/conversations/${chat.id}/messages`;
  const run = await (await page.request.post(messagePath, {
    data: { content: '评审支付网关超时策略', request_key: crypto.randomUUID() },
  })).json();
  const runPath = `/api/runs/${run.id}`;
  const paused = await page.request.post(runPath + '/pause');
  expect(paused.ok()).toBeTruthy();
  expect((await paused.json()).status).toBe('paused');
  const queued = await (await page.request.post(messagePath, {
    data: { content: '之后核对重试策略', request_key: crypto.randomUUID() },
  })).json();
  expect(queued.status).toBe('queued');
  const collection = await page.request.post('/api/retrieval/collections', {
    data: { name: 'EXEC-12 支付网关高可用专题', description: '' },
  });
  expect(collection.ok()).toBeTruthy();

  for (const width of widths) {
    await resize(page, width);
    await page.goto(`/chat/${chat.id}`);
    await expect(page.getByText('任务已暂停', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '使用指南', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '取消排队' })).toBeVisible();
    await capture(page, 'paused-guidance', width);
    await page.getByRole('button', { name: '挂载知识库' }).click();
    const menu = page.getByRole('region', { name: '知识库挂载范围' });
    await expect(menu.getByRole('button')).toHaveCount(3);
    await capture(page, 'knowledge-popover', width);
    await menu.getByRole('button', { name: /按知识集多选/ }).click();
    const picker = page.getByRole('dialog', { name: '按知识集多选挂载' });
    await picker.getByRole('searchbox').fill('EXEC-12');
    await picker.getByRole('button', { name: '全选', exact: true }).click();
    const checkbox = picker.getByRole('checkbox', { name: /EXEC-12 支付网关高可用专题/ });
    await expect(checkbox).toBeChecked();
    await capture(page, 'knowledge-picker', width);
    await picker.getByRole('button', { name: '清空选择' }).click();
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await picker.getByRole('button', { name: '应用所选知识集' }).click();
    await expect(page.getByRole('button', { name: '移除挂载 EXEC-12 支付网关高可用专题' })).toBeVisible();
    await page.goto('/runs/' + run.id);
    const actions = page.getByRole('group', { name: '运行操作' });
    await expect(actions.getByRole('button', { name: '恢复任务' })).toBeEnabled();
    await expect(actions.getByRole('button', { name: '停止本次任务' })).toBeEnabled();
    await expect(page.getByText('已暂停', { exact: true })).toHaveCount(1);
    await expect(page.getByText('排队中', { exact: true })).toHaveCount(0);
    await capture(page, 'paused-run-details', width);
    await actions.getByRole('link', { name: '回到对话' }).click();
  }

  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await input.fill('仅分析发生在渠道 B 的超时。');
  const response = page.waitForResponse((item) => item.url().endsWith(runPath + '/guide-and-resume'));
  await input.press('Enter');
  const resumed = await response;
  expect(resumed.status()).toBe(202);
  expect(await resumed.json()).toMatchObject({ run_id: run.id, generation: run.generation + 1,
    guidance: { target_generation: run.generation + 1, status: 'pending' } });
  await expect(page.getByText('仅分析发生在渠道 B 的超时。', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(page.getByText('任务已暂停', { exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`/api/runs/${queued.id}`)).json()).status).toBe('queued');
});

test('switches writing branches in the chat dock and rebinds a clean conversation while preserving the original', async ({ page }) => {
  const prior = await (await page.request.post('/api/conversations', { data: { title: '原研发会话' } })).json();
  const started = await page.request.post(`/api/conversations/${prior.id}/research-task`, {
    data: { operation_id: crypto.randomUUID(), goal: '核对渠道连接池瓶颈及保护策略' },
  });
  expect(started.status()).toBe(201);
  const task = await started.json();
  const base = `/api/research-tasks/${task.id}`;
  const main = `${base}/branches/${task.main_branch_id}`;
  const preview = await (await page.request.get(main + '/commit-preview')).json();
  const save = await page.request.post(main + '/commits', {
    data: { operation_id: crypto.randomUUID(), preview_hash: preview.preview_hash },
  });
  expect(save.status()).toBe(201);
  const commit = await save.json();
  const fork = await page.request.post(base + '/branches', {
    data: { operation_id: crypto.randomUUID(), source_commit_id: commit.id, name: 'RFC-B 异步方案' },
  });
  expect(fork.status()).toBe(201);

  await page.goto(`/chat/${prior.id}`);
  for (const width of widths) {
    await resize(page, width);
    await page.getByRole('button', { name: /切换写入分支/ }).click();
    const menu = page.getByRole('menu', { name: '切换当前会话写入分支' });
    await expect(menu.getByRole('menuitemradio', { name: /RFC-B 异步方案/ })).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { checked: true })).toHaveCSS('color', 'rgb(34, 93, 77)');
    await capture(page, 'dock-branch-menu', width);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '更多研发操作' }).click();
    const more = page.getByRole('menu', { name: '更多研发操作' });
    await expect(more.getByRole('menuitem', { name: '研发成果' })).toHaveCSS('border-top-width', '0px');
    await expect(more.getByRole('menuitem', { name: '取消任务' })).toHaveCSS('color', 'rgb(160, 62, 54)');
    await expect(more.getByRole('menuitem', { name: /解除会话关联/ })).toHaveCSS('color', 'rgb(160, 62, 54)');
    await capture(page, 'dock-more-menu', width);
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button', { name: /切换写入分支/ }).click();
  await page.getByRole('menuitemradio', { name: /RFC-B 异步方案/ }).click();
  await expect(page.getByRole('button', { name: /切换写入分支.*RFC-B 异步方案/ })).toBeVisible();
  await page.getByRole('button', { name: /切换写入分支/ }).click();
  await page.getByRole('menuitem', { name: '为当前分支新开会话' }).click();
  await expect(page).not.toHaveURL(new RegExp(`/chat/${prior.id}$`));
  await expect(page.getByRole('button', { name: /切换写入分支.*RFC-B 异步方案/ })).toBeVisible();
  expect(await (await page.request.get(`/api/conversations/${prior.id}/research-task`)).json()).toBeNull();
});

test('the workbench removes and reconnects the conversation without deleting the original chat history', async ({ page }) => {
  const first = await (await page.request.post('/api/conversations', { data: { title: '已关联支付路线' } })).json();
  const idle = await (await page.request.post('/api/conversations', { data: { title: '空闲研发笔记' } })).json();
  const response = await page.request.post(`/api/conversations/${first.id}/research-task`, {
    data: { operation_id: crypto.randomUUID(), goal: '核对主线流量阈值' },
  });
  expect(response.status()).toBe(201);
  const task = await response.json();
  await page.goto(`/research/${task.id}`);
  for (const width of widths) {
    await resize(page, width);
    await page.getByRole('button', { name: /已关联会话.*已关联支付路线/ }).click();
    const menu = page.getByRole('menu', { name: '会话与任务关联' });
    await expect(menu.getByRole('menuitem', { name: '打开当前对话' })).toHaveAttribute('href', '/chat/' + first.id);
    await expect(menu.getByRole('menuitem', { name: /为当前分支新开干净会话/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /解除会话关联/ })).toHaveCSS('color', 'rgb(160, 62, 54)');
    await capture(page, 'workbench-conversation-menu', width);
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button', { name: /已关联会话/ }).click();
  await page.getByRole('menuitem', { name: /解除会话关联/ }).click();
  await page.getByRole('dialog', { name: '解除会话关联' }).getByRole('button', { name: '解除关联' }).click();
  await expect(page.getByRole('button', { name: '未关联会话', exact: true })).toBeVisible();
  const firstMessages = await (await page.request.get(`/api/conversations/${first.id}/messages`)).json();
  expect(firstMessages.some((message: { content: string }) => message.content.includes('核对主线流量阈值'))).toBeTruthy();
  await page.getByRole('button', { name: '未关联会话', exact: true }).click();
  await page.getByRole('menuitem', { name: /关联空闲会话/ }).click();
  const picker = page.getByRole('dialog', { name: '关联空闲会话' });
  await picker.getByRole('searchbox', { name: '搜索会话' }).fill('空闲研发');
  await chooseSelect(picker.getByRole('combobox', { name: '选择空闲会话' }), idle.id);
  await picker.getByRole('button', { name: '确认关联' }).click();
  await expect(page.getByRole('button', { name: /已关联会话.*空闲研发笔记/ })).toBeVisible();
  expect((await (await page.request.get('/api/research-tasks/' + task.id)).json()).home_conversation_id).toBe(idle.id);
});
