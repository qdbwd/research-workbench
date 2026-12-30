import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

test('F11 F12 真实分片、抽样、配额、队列、策略、对话驳回与卷健康', async ({ page, request }) => {
  test.setTimeout(120000);
  const errors: string[] = [],
    uploads: string[] = [],
    details: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 500) errors.push(r.status() + ' ' + r.url());
  });
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith('/api/compute-assets/uploads'))
      uploads.push(r.method() + ' ' + path.replace(/uploads\/[^/]+/, 'uploads/id'));
    else if (r.method() === 'GET' && path.startsWith('/api/compute-assets/')) details.push(path);
  });
  const shot = async (name: string) => {
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(0);
    await page.screenshot({
      path: fileURLToPath(
        new URL('../../artifacts/verification/current/screenshots/exec49-' + name + '.png', import.meta.url),
      ),
      animations: 'disabled',
    });
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const tab = (name: RegExp) => page.getByRole('tab', { name });
  const json = async (path: string) => {
    const r = await request.get('/api/' + path);
    expect(r.ok()).toBe(true);
    return r.json();
  };
  const inventory = () => json('compute-assets');
  const jobs = () => json('downloads');
  const settings = () => json('downloads/settings');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/sources');
  await tab(/^数据与模型/).click();
  await expect(button('受控下载')).toBeDisabled();
  expect((await inventory()).quota.used_bytes).toBe(0);
  const header = '编号,查询问题,文档编号,相似度,相关性等级,数据来源,标注说明\n';
  const rows = [
    '缓存命中率如何计算',
    '中文分词的召回损失',
    '同义词扩展',
    '长文本的切分策略',
    '稀疏与稠密检索对比',
    '第六行不应展示',
  ].map(
    (s, i) =>
      [i + 1, s, 'doc-10' + i, '0.9' + i, 3, '检索验证集', '"人工复核, 通过"'].join(',') + '\n',
  );
  const buffer = Buffer.from(header + rows.join('') + rows[5].repeat(130000));
  expect(buffer.length).toBeGreaterThan(8388608);
  expect(buffer.length).toBeLessThan(16777216);
  await button('上传数据/模型').click();
  await page
    .getByLabel('选择数据或模型文件')
    .setInputFiles({ name: 'retrieval.csv', mimeType: 'text/csv', buffer });
  const name = '中文检索评测集 · 人工标注样本';
  await page.getByLabel(/展示名称/).fill(name);
  await page.getByLabel(/标签（逗号/).fill('检索, 评测');
  await page.getByLabel(/备注说明/).fill('用于对比不同分词方案下的文档召回率');
  await button('开始分片上传').click();
  await expect(page.getByText(name, { exact: true })).toBeVisible({ timeout: 20000 });
  expect(uploads).toEqual([
    'POST /api/compute-assets/uploads',
    'PUT /api/compute-assets/uploads/id/chunks/0',
    'PUT /api/compute-assets/uploads/id/chunks/1',
    'POST /api/compute-assets/uploads/id/complete',
  ]);
  const saved = await inventory();
  expect(saved.quota.used_bytes).toBe(buffer.length);
  expect(saved.quota.reserved_bytes).toBe(0);
  await page.reload();
  await expect(tab(/^数据与模型/)).toHaveAttribute('aria-selected', 'true');
  await expect(button('查看抽样')).toBeVisible();
  expect(details).toHaveLength(0);
  await button('查看抽样').click();
  const table = page.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(6);
  await expect(table).toContainText('查询问题');
  await expect(table).toContainText('稀疏与稠密检索对比');
  await expect(table).not.toContainText('第六行不应展示');
  expect(details).toEqual(['/api/compute-assets/' + saved.items[0].id]);
  await shot('assets-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      table.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth),
    )
    .toBeGreaterThan(0);
  await button('编辑备注').scrollIntoViewIfNeeded();
  await button('编辑备注').click({ trial: true });
  await shot('assets-390');
  await page.setViewportSize({ width: 1440, height: 960 });
  await button('编辑备注').click();
  await page.getByLabel('备注说明').fill('已复核中文列与引号');
  await button('保存修改').click();
  await expect(page.getByText('已复核中文列与引号')).toBeVisible();
  expect((await inventory()).items[0].content_sha256).toBe(saved.items[0].content_sha256);
  await button('清理本地文件').click();
  await expect(page.getByRole('dialog')).toContainText('无法自动重新拉取');
  await button('确认清理本地文件').click();
  await expect(button('需重新导入')).toBeDisabled();
  expect((await inventory()).quota.used_bytes).toBe(0);
  expect((await inventory()).items[0].status).toBe('evicted');
  await button('彻底删除').click();
  await expect(page.getByRole('dialog')).toContainText('释放 0 B');
  await button('确认彻底删除').click();
  await expect(page.getByText('还没有数据与模型资产')).toBeVisible();
  expect((await inventory()).items).toHaveLength(0);
  await tab(/^下载管理/).click();
  await expect(button('批准下载')).toBeDisabled();
  await expect(button('删除')).toBeVisible();
  await shot('downloads-1440');
  await button('阅读材料').click();
  await expect(button('批准下载')).toHaveCount(0);
  await button('已完成').click();
  await button('删除').click();
  await expect(button('删除')).toHaveCount(0);
  const remaining = await jobs();
  expect(remaining.items).toHaveLength(1);
  const job = remaining.items[0];
  expect(job.status).toBe('awaiting_approval');
  await page.getByRole('link',{name:/白名单与配额策略/}).click();
  await expect(page).toHaveURL('/system?tab=integrations#download-policy');
  const before = await settings();
  expect(before.downloads_enabled).toBe(false);
  await page.getByLabel(/免审阈值/).fill('17');
  await button('保存策略').click();
  await expect(page.getByText('受控下载策略已保存')).toBeVisible();
  expect(await settings()).toMatchObject({
    revision: before.revision + 1,
    auto_approve_max_bytes: 17 * 1048576,
  });
  await page.goto('/chat/' + job.conversation_id);
  const card = page.getByRole('region', { name: '待批准操作' });
  await expect(card).toContainText(job.display_name);
  await expect(button('批准下载')).toBeDisabled();
  const input = page.locator('#message');
  await expect(input).toBeEditable();
  await input.fill('先核对评测集的许可范围。');
  await expect(button('发送')).toBeEnabled();
  expect((await card.boundingBox())!.y).toBeLessThan((await input.boundingBox())!.y);
  await shot('chat-approval-1440');
  await button('拒绝').click();
  await page.getByLabel(/驳回原因/).fill('请改用小样本');
  await button('确认驳回').click();
  await expect(card).toHaveCount(0);
  expect((await jobs()).items[0]).toMatchObject({
    status: 'rejected',
    rejection_reason: '请改用小样本',
  });
  await expect(input).toHaveValue('先核对评测集的许可范围。');
  await input.fill('继续核对。');
  await expect(input).toHaveValue('继续核对。');
  await page.goto('/system');
  const foundation = page.getByRole('region', { name: '基础依赖' });
  await expect(foundation).toContainText('数据与模型卷正常可读写');
  await expect(foundation).toContainText('6 / 6 正常');
  expect(errors).toEqual([]);
});
