import { expect, test, type Locator, type Page } from '@playwright/test';

const output = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const drawer = (page: Page) => button(page, '切换右侧工作台');
const widthOf = async (element: Locator) => (await element.boundingBox())!.width;
async function drag(page: Page, handle: Locator, delta: number) {
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 8 });
  await expect(handle.locator('.resize-tooltip')).toBeVisible();
  await page.mouse.up();
}
async function shot(page: Page, name: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  await page.screenshot({ path: output + '/exec34-' + name + '.png', animations: 'disabled' });
}
async function article(page: Page, id: string, mobile: boolean) {
  const suffix = mobile ? '390' : '1440';
  await page.goto('/knowledge/' + id);
  await page.getByRole('link', { name: '配置依据' }).click();
  const viewer = page.getByRole('region', { name: '资料查看器' });
  await expect(viewer.getByText('全文结束')).toBeAttached();
  const collapse = button(page, mobile ? '返回文章' : '收起右侧分栏');
  if (mobile) {
    expect(await widthOf(viewer)).toBe(390);
    await expect(page.locator('.object-primary')).toHaveAttribute('inert');
  } else {
    await drag(page, page.locator('.resize-right'), -200);
    expect(await widthOf(viewer)).toBe(660);
    expect(await widthOf(page.locator('.object-primary'))).toBeGreaterThanOrEqual(380);
  }
  await shot(page, 'article-' + suffix);
  await collapse.click();
  await expect(viewer).toHaveCount(0);
  const reopen = button(page, '展开资料栏 (1)');
  await expect(reopen).toBeVisible();
  await shot(page, 'restore-' + suffix);
  await reopen.click();
  await expect(viewer.getByRole('tab', { name: '配置依据' })).toBeFocused();
  await collapse.click();
  await button(page, '关闭全部标签').click();
  await expect(reopen).toHaveCount(0);
  await expect(viewer).toHaveCount(0);
}

test('E1 E3 desktop layout, persistence, catalogue, embedded research and article recovery', async ({ page, request }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { article: id, chat } = await (await request.post('/api/__offline/object-links')).json();
  const title = '平台部署核对资料';
  expect((await request.post('/api/sources/text', { data: { title, content: '发布之前需要核对版本。' } })).ok()).toBe(true);
  await page.goto('/');
  const hide = button(page, '收起左侧导航栏'), show = button(page, '展开左侧导航栏');
  await hide.click();
  await expect(show).toBeFocused();
  await page.reload();
  await expect(page.locator('.sidebar')).toBeHidden();
  await show.click();
  await expect(hide).toBeFocused();
  const plus = button(page, '更多设置与材料');
  await plus.hover();
  await expect(plus).toHaveCSS('background-color', 'rgb(241, 243, 245)');
  await plus.click();
  await expect(plus).toHaveCSS('background-color', 'rgb(233, 236, 239)');
  await plus.click();
  await drawer(page).click();
  await page.getByLabel('筛选资料').fill(title);
  const material = page.getByRole('button', { name: new RegExp(title) });
  await expect(material).toBeVisible();
  await shot(page, 'catalog-1440');
  await material.click();
  const viewer = page.getByRole('region', { name: '资料查看器' });
  await expect(viewer.getByText('发布之前需要核对版本。')).toBeVisible();
  const left = page.locator('.resize-left'), right = page.locator('.resize-right');
  const widths = async () => [await widthOf(page.locator('.sidebar')), await widthOf(page.locator('.chat-page')), await widthOf(viewer)];
  await drag(page, left, 64);
  await drag(page, right, -100);
  await expect.poll(widths).toEqual([320, 560, 560]);
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(page.locator('.chat-page')).toHaveAttribute('inert');
  await expect(right).toHaveCount(0);
  await expect.poll(() => widthOf(viewer)).toBe(900);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(widths).toEqual([320, 560, 560]);
  await left.dblclick();
  await right.dblclick();
  await expect.poll(widths).toEqual([256, 724, 460]);
  await hide.click();
  await drag(page, right, -490);
  expect(await widthOf(viewer)).toBe(950);
  await shot(page, 'wide-1440');
  await show.click();
  await expect.poll(widths).toEqual([256, 380, 804]);
  await drag(page, left, -56);
  await expect.poll(widths).toEqual([200, 436, 804]);
  await drag(page, left, 56);
  await expect.poll(widths).toEqual([256, 380, 804]);
  await right.dblclick();
  await page.goto('/chat/' + chat);
  await drawer(page).click();
  await page.getByRole('button', { name: /配置依据/ }).click();
  await expect(viewer.getByText('全文结束')).toBeAttached();
  await shot(page, 'chat-1440');
  await drawer(page).click();
  await expect(drawer(page)).toContainText('1');
  const conversation = await (await request.post('/api/conversations', { data: { title: '研发工作区验收' } })).json();
  expect((await request.post('/api/conversations/' + conversation.id + '/research-task',
    { data: { auto_run: false, operation_id: 'layout', goal: '核对部署清单' } })).ok()).toBe(true);
  await page.goto('/chat/' + conversation.id);
  await page.getByRole('button', { name: /^在右侧查看研发任务/ }).click();
  await hide.click();
  const tabs = page.locator('.chat-header h1');
  await expect(tabs).toBeVisible();
  const box = (await show.boundingBox())!;
  expect((await tabs.boundingBox())!.x).toBeGreaterThan(box.x + box.width);
  await expect(drawer(page)).toHaveAttribute('aria-expanded', 'true');
  await drag(page, right, -32);
  expect(await widthOf(viewer)).toBe(492);
  await shot(page, 'research-1440');
  await right.dblclick();
  await article(page, id, false);
});

test('E2 E3 mobile navigation, five controls, overlay isolation and article recovery', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { article: id, chat } = await (await request.post('/api/__offline/object-links')).json();
  await page.goto('/chat/' + chat);
  await expect(page.locator('.new-chat')).toBeVisible();
  await page.getByRole('button',{name:'展开导航菜单'}).click();
  const navigation = page.getByRole('dialog',{name:'导航菜单'});
  await expect(navigation.getByRole('navigation', { name: '主要功能' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(navigation).not.toBeVisible();
  await button(page, '最近对话').click();
  await button(page, '关闭最近对话').click();
  await expect(page.locator('.resize-handle,.sidebar-toggle')).toHaveCount(0);
  for (const name of ['更多设置与材料', '挂载知识库', '执行权限', /^上下文 /, '模型与思考强度']) {
    const control = page.getByRole('button', { name });
    await expect(control).toBeInViewport({ ratio: 1 });
    await expect(control).toHaveCSS('border-top-width', '0px');
  }
  await shot(page, 'chat-390');
  await drawer(page).click();
  await expect(page.locator('.chat-page')).toHaveAttribute('inert');
  await expect(page.locator('.sidebar')).toHaveAttribute('inert');
  await page.getByLabel('筛选资料').dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(button(page, '返回会话')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toBeFocused();
  await article(page, id, true);
});

test('E1 real workspace file and citation tabs survive collapse and Escape', async ({ page, request }) => {
  const seed = await request.post('/api/__offline/chat-citation-seed?preview_files=true');
  expect(seed.ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/chat/' + (await seed.json()).conversation_id);
  const input = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await input.fill('核验资料栏');
  const pane = page.getByRole('region', { name: '资料查看器' });
  const file = page.getByRole('link', { name: '工作区原文' });
  for (const name of ['紧急变更规程', '固定交付', '工作区原文']) {
    await page.getByRole('link', { name }).click();
  }
  await expect(pane.getByRole('table')).toBeVisible();
  await expect(pane.getByRole('tab')).toHaveCount(3);
  await drawer(page).click();
  await expect(file).toBeFocused();
  await expect(drawer(page)).toContainText('3');
  await drawer(page).click();
  await expect(pane.getByRole('tab', { name: '工作区原文' })).toBeFocused();
  await button(page, '目录').click();
  await expect(pane.getByRole('button', { name: /工作区原文/ })).toBeVisible();
  await button(page, '返回已打开标签 (3)').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button(page, '返回会话')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(file).toBeFocused();
  await expect(input).toHaveValue('核验资料栏');
});

test('P1-2 research map split keeps top alignment, breathing room and collapsed expand-button clearance', async ({ page, request }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { link } = await (await request.post('/api/__offline/object-links')).json();
  const conversation = await (await request.post('/api/conversations', { data: { title: '研究地图分栏间距验收' } })).json();
  const task = await (await request.post('/api/conversations/' + conversation.id + '/research-task', {
    data: { auto_run: false, operation_id: 'split-padding', goal: '核对研究地图分栏留白与收起避让' },
  })).json();
  const mapUrl = '/api/research-tasks/' + task.id + '/map';
  const saved = await request.post(mapUrl, {
    data: {
      operation_id: 'node-1',
      expected_control_version: task.control_version,
      expected_revision_id: task.head.id,
      operation: {
        action: 'save',
        node: {
          question: 'A. 分栏展开与收起左栏时是否安全避让？',
          status: 'resolved',
          reason: '核对工作台顶部间距与左右留白。',
          conclusion: '详细依据见' + link,
          criteria: '展开态不贴边不下跳，收起滚动不遮字。',
          details: '补充说明段落。\n\n'.repeat(18) + '底部核对完成。',
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const firstNodeId = (await saved.json()).map.nodes[0].id;
  await page.goto('/research/' + task.id + '?tab=map&node=' + firstNodeId);
  const header = page.locator('.main header').first();
  await expect(header).toBeVisible();
  const headerBefore = (await header.boundingBox())!;
  const sidebarBefore = (await page.locator('.sidebar').boundingBox())!;

  await page.getByRole('link', { name: '配置依据' }).click();
  const viewer = page.getByRole('region', { name: '资料查看器' });
  await expect(viewer.getByText('全文结束')).toBeAttached();

  const headerAfter = (await header.boundingBox())!;
  const primaryBox = (await page.locator('.object-primary').boundingBox())!;
  const primaryContentBox = (await page.locator('.object-primary > div').first().boundingBox())!;
  const viewerBox = (await viewer.boundingBox())!;

  expect(Math.abs(headerAfter.y - headerBefore.y)).toBeLessThanOrEqual(2);
  expect(primaryBox.x - (sidebarBefore.x + sidebarBefore.width)).toBeGreaterThanOrEqual(16);
  expect(viewerBox.x - (primaryContentBox.x + primaryContentBox.width)).toBeGreaterThanOrEqual(12);

  await button(page, '收起左侧导航栏').click();
  const expand = button(page, '展开左侧导航栏');
  await expect(expand).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 320));
  const expandBox = (await expand.boundingBox())!;
  const collapsedPrimaryBox = (await page.locator('.object-primary').boundingBox())!;
  expect(expandBox.x + expandBox.width).toBeLessThanOrEqual(collapsedPrimaryBox.x);
  await shot(page, 'research-map-split-1440');
});
