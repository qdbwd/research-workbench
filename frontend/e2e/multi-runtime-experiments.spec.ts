import { expect, test } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('E11 真实接口：草稿挂载、只读审批、运行与归档、产出入仓、伴生实况与系统观测', async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  const m = JSON.parse(readFileSync(process.env.EXEC52_FIXTURE_FILE!, 'utf8')) as {
    task: string;
    branch: string;
    chat: string;
    series: string;
    draft: string;
    runs: Record<string, string>;
  };
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 500) errors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  const base = '/api/research-tasks/' + m.task,
    route = (series: string, attempt?: string) =>
      '/research/' +
      m.task +
      '?' +
      new URLSearchParams({
        tab: 'experiments',
        branch: m.branch,
        series,
        ...(attempt && { attempt }),
      });
  const b = (name: string) => page.getByRole('button', { name, exact: true }),
    t = (name: RegExp) => page.getByRole('tab', { name });
  const out = new URL('../../artifacts/verification/current/', import.meta.url);
  mkdirSync(fileURLToPath(out), { recursive: true });
  const shot = async (name: string) =>
    page.screenshot({
      path: fileURLToPath(new URL('exec52-' + name + '.png', out)),
      animations: 'disabled',
    });
  const noOverflow = async () =>
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  const get = async (path: string) => {
    const r = await request.get(path);
    expect(r.ok()).toBe(true);
    return r.json();
  };
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(route(m.draft));
  await b('修订草稿').click();
  await page.getByRole('combobox', { name: '运行环境', exact: true }).click();
  await expect(page.getByRole('option', { name: /GPU 深度学习/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.getByRole('option', { name: /轻量 Python/ }).click();
  await page.getByRole('combobox', { name: '选择挂载资产' }).click();
  await page.getByRole('option', { name: /评测子集/ }).click();
  await b('添加挂载').click();
  await page.getByLabel('挂载别名 1').fill('eval-data');
  await b('保存草稿修订').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const draft = await get(base + '/experiment-series/' + m.draft);
  expect(draft.runtime_profile).toBe('cpu-lite');
  expect(draft.asset_mounts[0]).toMatchObject({
    alias: 'eval-data',
    asset_name_snapshot: '评测子集',
  });
  await t(/只读输入与挂载资产/).click();
  await expect(page.getByText('./assets/eval-data')).toBeVisible();
  await page.goto(route(m.series, m.runs.awaiting_approval));
  await b('审阅并决策（批准 / 驳回）').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /代码文件/ }).click();
  await dialog.getByRole('button', { name: 'lib/score.py' }).click();
  await expect(dialog.locator('pre')).toContainText('return 42');
  // 本用例审阅而不派发任务，五项外部能力全程关闭。
  await dialog.getByRole('button', { name: '返回', exact: true }).click();
  await page.goto(route(m.series, m.runs.running));
  await t(/^实时日志/).click();
  await expect(page.getByText(/第一阶段正在处理真实样本/)).toBeVisible();
  const phaseBox = await page.getByRole('combobox', { name: '日志阶段' }).boundingBox();
  const pauseBox = await b('暂停自动刷新').boundingBox();
  expect(phaseBox && pauseBox && phaseBox.y < pauseBox.y + pauseBox.height && pauseBox.y < phaseBox.y + phaseBox.height).toBe(true);
  await b('暂停自动刷新').click();
  await expect(b('继续自动刷新')).toBeVisible();
  await expect(page.getByRole('link', { name: /下载完整/ })).toHaveCount(0);
  await page.goto(route(m.series, m.runs.failed));
  await expect(page.getByText('显卡显存不足', { exact: true })).toBeVisible();
  await page.goto(route(m.series, m.runs.completed));
  await t(/^运行日志/).click();
  await expect(page.getByRole('link', { name: '下载完整 stdout.log' })).toBeVisible();
  expect(
    await (
      await request.get(base + '/experiments/' + m.runs.completed + '/artifacts/stdout.log')
    ).text(),
  ).toContain('归档输出');
  await expect(page.getByText(/归档输出/).first()).toBeVisible();
  await shot('workbench-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow();
  await shot('workbench-390');
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/chat/' + m.chat);
  const strip = page.getByRole('region', { name: '实验实况', exact: true });
  await expect(strip.getByRole('button', { name: '审阅并决策' })).toBeVisible();
  await expect(strip.getByRole('article')).toHaveCount(1);
  await expect(strip.getByRole('button', { name: '查看详情' })).toBeVisible();
  const expand = strip.getByRole('button', { name: /还有 .* 项实验实况.*展开全部/ });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await strip.scrollIntoViewIfNeeded();
  await shot('chat-live-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await expand.click();
  await expect(strip.getByRole('button', { name: '查看归因' })).toBeVisible();
  await strip.getByRole('button', { name: '查看日志' }).click();
  await expect(page.locator('iframe').last()).toHaveAttribute(
    'src',
    new RegExp('attempt=' + m.runs.running),
  );
  await expect(
    page.frameLocator('iframe').last().getByRole('tab', { name: '实时日志' }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(page.frameLocator('iframe').last().getByRole('heading', { name: /第 \d+ 轮运行详情/ })).toBeInViewport();
  await expect(b('返回会话')).toBeVisible();
  await noOverflow();
  await b('返回会话').click();
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(route(m.series, m.runs.completed));
  await page.goto(route(m.series, m.runs.awaiting_approval));
  await b('审阅并决策（批准 / 驳回）').click();
  const rejected = page.waitForResponse(
    (r) =>
      r.url().endsWith('/experiments/' + m.runs.awaiting_approval) &&
      r.request().method() === 'POST',
  );
  await page.getByRole('dialog').getByRole('button', { name: '驳回提案', exact: true }).click();
  expect((await rejected).ok()).toBe(true);
  expect((await get(base + '/experiments/' + m.runs.awaiting_approval)).status).not.toBe(
    'awaiting_approval',
  );
  await page.goto(route(m.series, m.runs.completed));
  await b('保存为数据与模型').click();
  await page.getByLabel('资产名称').fill('离线验证权重');
  await b('确认保存').click();
  await expect(page.getByText(/由你保存/)).toBeVisible();
  await page.getByRole('link', { name: /前往数据与模型资产仓/ }).click();
  await expect(page.getByText('离线验证权重', { exact: true }).first()).toBeVisible();
  const assets = await get('/api/compute-assets');
  expect(assets.items.find((a: { name: string }) => a.name === '离线验证权重')).toMatchObject({
    category: 'model',
    origin_type: 'experiment',
    status: 'ready',
    file_count: 1,
  });
  await page.goto('/system');
  await expect(page.getByText('多环境执行器未启用', { exact: false })).toBeVisible();
  await page.getByText('多环境实验引擎', { exact: true }).scrollIntoViewIfNeeded();
  await shot('system-1440');
  expect((await get('/api/readiness')).runtimes.provisioner_enabled).toBe(false);
  expect(errors).toEqual([]);
});
