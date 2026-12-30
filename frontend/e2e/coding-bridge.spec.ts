import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('F11 真实连接器配对与协同编码、抢答、权限、送评入榜', async ({ page, request }) => {
  const m = JSON.parse(readFileSync(process.env.EXEC54_FIXTURE_FILE!, 'utf8'));
  const errors: string[] = [];
  page.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text());
  });
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  const b = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' });
  const dialog = page.getByRole('dialog'),
    panel = page.getByRole('region', { name: '本机编码连接器' });
  const base = '/api/research-tasks/' + m.task,
    series = base + '/experiment-series/' + m.series;
  const route =
    '/research/' +
    m.task +
    '?' +
    new URLSearchParams({ tab: 'experiments', branch: m.branch, series: m.series });
  const get = async (url: string) => {
    const r = await request.get(url);
    expect(r.ok()).toBe(true);
    return r.json();
  };
  const shot = async (name: string, width: number, where = panel) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await where.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    expect(await where.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.screenshot({
      path: fileURLToPath(
        new URL(
          '../../artifacts/verification/current/screenshots/exec54-' + name + '-' + width + '.png',
          import.meta.url,
        ),
      ),
      animations: 'disabled',
    });
  };
  const signal = (file: string) => writeFileSync(m.root + '/' + file, '');
  async function pair() {
    await panel.getByRole('button', { name: '生成配对凭证' }).click();
    await page.getByLabel('连接器名称').fill('离线研发工作站');
    await dialog.getByRole('button', { name: '生成配对凭证' }).click();
    await b('我已妥善保存并关闭').waitFor();
    const token = await dialog.locator('code').first().innerText();
    expect(/^rwb_[0-9a-f]{64}$/.test(token)).toBe(true);
    expect(
      await page.evaluate(
        (t) => [localStorage, sessionStorage].every((s) => !JSON.stringify(s).includes(t)),
        token,
      ),
    ).toBe(true);
    await b('我已妥善保存并关闭').click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate((t) => !document.body.textContent?.includes(t), token)).toBe(true);
    return token;
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/system#coding-bridge');
  await pair();
  await b('修改设置').click();
  await page.getByLabel(/单次默认超时/).fill('720');
  await b('保存设置').click();
  await expect
    .poll(async () => (await get('/api/coding-bridge')).bridge.default_timeout_seconds)
    .toBe(720);
  await b('撤销凭证').click();
  await b('确认撤销凭证').click();
  await expect.poll(async () => (await get('/api/coding-bridge')).configured).toBe(false);
  const token = await pair();
  const client = spawn(
    '/workspace/.venv/bin/python',
    ['/workspace/frontend/e2e/coding_bridge_client.py', m.root],
    { stdio: ['pipe', 'ignore', 'inherit'] },
  );
  client.stdin.end(token + '\n');
  try {
    await expect.poll(async () => (await get('/api/coding-bridge')).bridge.online).toBe(true);
    await b('重新检查').click();
    await expect(panel.getByText('在线', { exact: true })).toBeVisible();
    await page.getByRole('tab',{name:/运行与模型健康/}).click();
    const link = page.locator('a[href="/system?tab=integrations#coding-bridge"]');
    await expect(link).toHaveText('管理设置 ↓');
    await expect(link.locator('..')).toHaveClass(/text-muted/);
    await expect(link.locator('..')).toContainText('并行编码');
    await link.click();
    await expect(panel).toBeVisible();
    await shot('system', 1440);
    await shot('system', 390);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(route);
    async function create(goal: string, judge = false) {
      await b(judge ? '外部协同编写裁判' : '外部协同编写实验').click();
      await page.getByLabel(judge ? /本次裁判编写目标与验收要求/ : /本次编码目标与研究假设/).fill(goal);
      await b('批准并启动外部编码').click();
      await expect(dialog).toHaveCount(0);
    }
    // 从聊天进入真实伴生实验页，核对处理后提示能在原聊天自行消失。
    const live = page.getByRole('region', { name: '外部编码实况' });
    async function handleHandoff(judge: boolean) {
      const action = judge ? '采纳为本系列评测裁判' : '作废本次交卷';
      await expect(b(action)).toBeVisible();
      const latest = (await get(series + '/coding-delegations')).items[0];
      await page.goto('/chat/' + m.chat);
      const card = live.getByRole('article', {
        name: judge ? '外部编码 · 待采纳裁判' : '外部编码 · 待提交评测',
      });
      await expect(card).toContainText(latest.result_commit_sha.slice(0, 8));
      await expect(card).toContainText(latest.result_summary);
      if (!judge) {
        await shot('handoff', 1440, live);
        await shot('handoff', 390, live);
        await page.setViewportSize({ width: 1440, height: 960 });
      }
      await card
        .getByRole('button', { name: judge ? '前往实验页采纳 ↗' : '前往实验页提交评测 ↗' })
        .click();
      const frame = page.locator('iframe').last();
      await expect(frame).toHaveAttribute('src', new RegExp('series=' + m.series));
      await frame.contentFrame().getByRole('button', { name: action, exact: true }).click();
      if (!judge) await frame.contentFrame().getByRole('button', { name: '确认作废交卷' }).click();
      await expect(card).toHaveCount(0);
      await page.goto(route);
    }
    await create('独立计算召回率并保存为评测指标', true);
    await handleHandoff(true);
    await expect(page.getByText(/已采纳外部编写/)).toBeVisible();
    await b('锁定评测裁判').click();
    await b('确认锁定评测裁判').click();
    await expect(b('外部协同编写实验')).toBeEnabled();
    await b('开启有界自动迭代').click();
    await dialog.getByRole('switch').click();
    await b('签发独立预算袋并启动').click();
    await expect.poll(async () => (await get(series)).auto_loop_config.allow_external_coding).toBe(true);
    await b('中止自动迭代').click();
    await b('确认中止').click();
    await expect.poll(async () => (await get(series)).auto_loop_config.enabled).toBe(false);
    for (const i of [0, 1]) {
      signal('propose-' + i);
      await expect.poll(() => existsSync(m.root + '/proposed-' + i)).toBe(true);
      await page.goto('/chat/' + m.chat);
      await b(i ? '批准委派' : '驳回').click();
      if (i) {
        await b('停止编码').click();
        await b('确认停止编码').click();
      }
      await expect
        .poll(async () => (await get(series + '/coding-delegations')).items[0].status)
        .toBe('cancelled');
    }
    await page.goto(route);
    await create('作废演练');
    await handleHandoff(false);
    await expect
      .poll(async () => (await get(series + '/coding-delegations')).items[0].status)
      .toBe('discarded');
    await create('固定数据集与召回率口径，比较批大小的独立影响');
    await expect(b(/人工接管/)).toBeVisible();
    await page.goto('/chat/' + m.chat);
    await b('亲自答复').click();
    const reply = live.locator('input[aria-label]');
    await reply.fill('使用 relevance_label');
    await b('抢答回传').click();
    await expect(live.getByText(/能否调整主指标/)).toBeVisible();
    await shot('chat', 1440, live);
    await shot('chat', 390, live);
    const inputRect = await reply.boundingBox(),
      sendRect = await b('发送答复').boundingBox();
    expect(inputRect!.x + inputRect!.width).toBeLessThanOrEqual(sendRect!.x);
    expect(
      Math.abs(inputRect!.y + inputRect!.height / 2 - sendRect!.y - sendRect!.height / 2),
    ).toBeLessThan(3);
    expect((await live.boundingBox())!.height).toBeLessThan(844 * 0.36);
    await page.setViewportSize({ width: 1440, height: 960 });
    await live.getByRole('button', { name: /完整记录/ }).click();
    await expect(page.locator('iframe').last()).toHaveAttribute('src', new RegExp('series=' + m.series));
    const companion = page.frameLocator('iframe').last();
    await expect(companion.getByText(/能否调整主指标/)).toBeVisible();
    await live.getByRole('textbox').fill('保持召回率');
    await reply.press('Enter');
    await expect(companion.getByText('待确认本机动作', { exact: true })).toBeVisible();
    const permissionResponse = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/permission'),
    );
    await b('拒绝该动作').click();
    expect((await permissionResponse).ok()).toBe(true);
    await expect
      .poll(async () => (await get(series + '/coding-delegations')).items[0].status)
      .toBe('awaiting_permission');
    await page.goto(route);
    await b('始终允许该动作').click();
    await b('补充指示').click();
    await page.getByLabel(/补充研究指示/).fill('只保留一项变量');
    await b('发送补充指示').click();
    await expect(dialog).toHaveCount(0);
    signal('steered');
    const collected = page.getByRole('article', { name: /准入通过/ });
    await expect(collected).toBeVisible();
    await page.getByLabel(/入榜假设摘要/).fill('固定数据和裁判，减小批大小');
    await shot('experiments', 1440, collected);
    await shot('experiments', 390, collected);
    await b(/提交断网评测/).click();
    const job = (await get(series + '/coding-delegations')).items[0];
    const details = await get(base + '/coding-delegations/' + job.id);
    expect(details.clarifications.map((q: { routing: string }) => q.routing)).toEqual([
      'user_override',
      'escalated_policy',
    ]);
    await expect.poll(async () => (await get(series)).leaderboard[0]?.coding_delegation_id).toBe(job.id);
    await expect(
      page.getByText('Antigravity ' + job.result_commit_sha.slice(0, 8), { exact: true }),
    ).toHaveCount(2);
    await b(/协同编码留痕/).click();
    await expect(page.getByText(/已关联第 #1 轮/)).toBeVisible();
    const history = page.getByText(/已关联第 #1 轮/).locator('..');
    await expect(history).toContainText(/自动澄清/);
    await expect(history).not.toContainText(/\b[AP]M\b/);
    await shot('board', 1440, page.getByRole('table').first());
    await shot('board', 390, page.getByRole('table').first());
    // 上一轮仍在排队。新一轮升级为待拍板时，滚动前就必须完整露出编码卡。
    await create('固定召回率口径，检查排队期间的下一轮候选');
    await expect(b(/人工接管/)).toBeVisible();
    await page.goto('/chat/' + m.chat);
    const experiments = page.getByRole('region', { name: '实验实况' });
    await expect(experiments).toBeVisible();
    await b('亲自答复').click();
    await reply.fill('使用 relevance_label');
    await reply.press('Enter');
    await expect(live.getByText(/能否调整主指标/)).toBeVisible();
    expect(
      await live.evaluate((el) => {
        const slot = el.parentElement!.getBoundingClientRect(),
          rect = el.getBoundingClientRect();
        return rect.top >= slot.top - 1 && rect.bottom <= Math.min(innerHeight, slot.bottom) + 1;
      }),
    ).toBe(true);
    expect((await live.boundingBox())!.y).toBeLessThan((await experiments.boundingBox())!.y);
    await shot('dual', 390, live);
    await shot('dual', 1440, live);
    await page.goto(route);
    await b('停止编码').click();
    await b('确认停止编码').click();
    await expect
      .poll(async () => (await get(series + '/coding-delegations')).items[0].status)
      .toBe('cancelled');
    expect(errors).toEqual([]);
  } finally {
    try {
      signal('disconnect');
      await expect.poll(() => client.exitCode, { timeout: 5000 }).toBe(0);
    } finally {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
    }
  }
});
