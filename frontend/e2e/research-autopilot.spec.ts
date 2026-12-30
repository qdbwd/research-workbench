import { expect, test, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const screenshots = fileURLToPath(
  new URL('../../artifacts/verification/current/screenshots/', import.meta.url),
);
const fixture = process.env.EXEC59_FIXTURE_FILE!;
async function stage(action: string, task: string, run: string) {
  const base = fixture.replace(/\.json$/, ''),
    seq = randomUUID();
  await writeFile(base + '.stage', JSON.stringify({ action, task, run, seq }));
  await rename(base + '.stage', base + '.request');
  let result: Record<string, string> = {};
  await expect
    .poll(async () => {
      try {
        result = JSON.parse(await readFile(base + '.reply', 'utf8'));
        return result.seq;
      } catch {
        return '';
      }
    })
    .toBe(seq);
  if (result.error) throw new Error('离线历史夹具：' + result.error);
  return result;
}
async function photos(page: Page, scene: string, focus: Locator) {
  await mkdir(screenshots, { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await expect(focus).toBeVisible();
    await focus.scrollIntoViewIfNeeded();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    const box = await focus.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(-1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    if (scene === 'workbench-tabs') {
      const tabs = focus.getByRole('tab');
      await expect(tabs).toHaveCount(5);
      await expect(tabs.nth(2)).toContainText('1 系列');
      const sizes = await focus.evaluate((nav) => ({
        content: nav.scrollWidth,
        available: nav.clientWidth,
        // 徽章使各标签高度不同，居中排列时同一行共享纵向中心。
        rows: new Set(
          Array.from(nav.children, (el) => {
            const rect = el.getBoundingClientRect();
            return Math.round(rect.top + rect.height / 2);
          }),
        ).size,
        wrap: getComputedStyle(nav).flexWrap,
      }));
      console.log('tabs', width, sizes);
      expect(sizes.content).toBeLessThanOrEqual(sizes.available);
      expect(sizes.wrap).toBe(width === 390 ? 'wrap' : 'nowrap');
      if (width === 390) expect(sizes.rows).toBeGreaterThan(1);
      else expect(sizes.rows).toBe(1);
    }
    if (scene === 'plan-approved') {
      await expect(focus).toBeInViewport();
      await expect(focus.locator('time')).toBeVisible();
      expect(await focus.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    }
    if (scene === 'decision-summary') {
      const bar = page.locator('.composer-dock').getByRole('region', { name: '持续推进续跑操作' });
      await expect(bar).toBeVisible();
      expect(
        await bar.evaluate(
          (e) =>
            e.scrollWidth <= e.clientWidth &&
            e.getBoundingClientRect().right <= innerWidth &&
            e.getBoundingClientRect().left >= 0,
        ),
      ).toBe(true);
      const field = bar.getByRole('textbox');
      const action = bar.getByRole('button', { name: '继续推进' });
      const rect = (await field.boundingBox())!;
      const primary = (await action.boundingBox())!;
      if (width === 390) expect(rect.y + rect.height).toBeLessThanOrEqual(primary.y);
      else {
        const count = (await bar.getByText('剩余 3 项待拍板').boundingBox())!;
        for (const item of [rect, count]) {
          expect(Math.abs(item.y + item.height / 2 - primary.y - primary.height / 2)).toBeLessThan(
            1,
          );
        }
      }
      expect(
        await focus.evaluate(
          (e) =>
            [e, ...e.querySelectorAll('*')].filter((n) => getComputedStyle(n).overflowY === 'auto')
              .length,
        ),
      ).toBe(0);
      expect(await focus.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
      if (width === 390) {
        const selected = focus.getByRole('button', { pressed: true });
        await selected.evaluate((e) => e.scrollIntoView({ block: 'center' }));
        await expect(selected).toBeInViewport({ ratio: 1 });
        await expect(focus.getByPlaceholder(/其他：输入自定义/)).toBeInViewport({ ratio: 1 });
        const float = page.getByRole('button', { name: '回到最新消息' });
        await expect(float).toBeVisible();
        const bounds = (await float.boundingBox())!;
        const dock = (await page.locator('.composer-dock').boundingBox())!;
        expect(Math.abs(bounds.x + bounds.width - (dock.x + dock.width - 12))).toBeLessThan(1);
        expect(Math.abs(bounds.y - (dock.y - 44))).toBeLessThan(1);
        await expect(page.locator('.chat-content')).toHaveCSS('padding-bottom', '56px');
        const overlaps = await focus.locator('button,input').evaluateAll(
          (els, b) =>
            els
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return (
                  r.left < b.x + b.width &&
                  r.right > b.x &&
                  r.top < b.y + b.height &&
                  r.bottom > b.y
                );
              })
              .map((el) => el.outerHTML.slice(0, 120)),
          bounds,
        );
        console.log('mobile float', bounds, 'overlaps', overlaps);
        expect(overlaps).toEqual([]);
        await page.screenshot({
          path: screenshots + 'exec60-float-390.png',
          animations: 'disabled',
        });
        await float.click();
        await expect(float).toHaveCount(0);
      } else await focus.evaluate((e) => e.scrollIntoView({ block: 'start' }));
    }
    await page.screenshot({
      path: screenshots + 'exec60-' + scene + '-' + width + '.png',
      animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
test('真实离线：保存偏好、新建计划、批准持续推进、修订、拍板、人工锁裁判并核对独立验收', async ({
  page,
}) => {
  page.setDefaultTimeout(10000);
  const pages: string[] = [],
    errors: string[] = [],
    servers: string[] = [];
  page.on('pageerror', (e) => pages.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 500) servers.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  const button = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' });
  const response = (end: string, method = 'POST') =>
    page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith(end) && r.request().method() === method,
      { timeout: 12000 },
    );
  const get = async (path: string) => {
    const r = await page.request.get(path);
    expect(r.ok()).toBe(true);
    return r.json();
  };
  await page.goto('/research');
  await button('研发全局设置').click();
  await button('长程推进偏好').click();
  const initial = await get('/api/research-execution/settings');
  await button('3 次').click();
  const settings = await Promise.all([
    response('/research-execution/settings', 'PATCH'),
    button('保存推进偏好').click(),
  ]).then((v) => v[0]);
  expect(settings.ok()).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '长程推进偏好已保存' })).toContainText(
    '将应用于新开启或下次续跑的任务',
  );
  await page.reload();
  await button('研发全局设置').click();
  await button('长程推进偏好').click();
  await expect(button('3 次')).toHaveAttribute('aria-pressed', 'true');
  expect(await get('/api/research-execution/settings')).toMatchObject({
    max_eval_rejections: 3,
    revision: initial.revision + 1,
  });
  await photos(page, 'execution-settings', page.getByRole('dialog'));
  await page.goto('/');
  await button('更多设置与材料').click();
  await page.getByRole('menuitem', { name: '研发模式' }).click();
  await expect(button('先对齐计划（默认）')).toHaveAttribute('aria-pressed', 'true');
  await page
    .getByRole('textbox', { name: '发送给研发助手的消息' })
    .fill('在封存的材料中比较关键词检索与候选重排的证据召回率');
  const created = await Promise.all([response('/research-task'), button('开始研发').click()]).then(
    (v) => v[0],
  );
  expect(created.ok()).toBe(true);
  expect(created.request().postDataJSON()).toMatchObject({ plan_mode: 'plan' });
  const task = await created.json();
  const t = task.id,
    b = task.main_branch_id,
    r = task.initial_run_id,
    chat = '/chat/' + task.home_conversation_id,
    base = '/api/research-tasks/' + t;
  await expect(page).toHaveURL(new RegExp(chat + '$'));
  const pending = await stage('proposal', t, r);
  const card = page.getByRole('region', { name: '研究计划提案' });
  await expect(card).toContainText('两种策略的召回率是否有差别');
  await expect(page.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeEnabled();
  await photos(page, 'plan-proposal', card.getByRole('heading'));
  await card.getByRole('button', { name: /查看 PLAN.md 全文/ }).click();
  await expect(card.locator('.markdown')).toBeVisible();
  await expect(card.locator('pre')).toHaveCount(0);
  await card.getByRole('button', { name: /收起 PLAN.md 全文/ }).click();
  const before = (await card.boundingBox())!;
  const approved = await Promise.all([
    response('/questions/' + pending.question + '/answer'),
    button('批准并开启持续推进').click(),
  ]).then((v) => v[0]);
  expect(approved.ok()).toBe(true);
  expect(approved.request().postDataJSON()).toMatchObject({ choice: 'approve_autopilot' });
  expect((await get(base)).head.state).toMatchObject({ plan_status: 'approved', plan_version: 1 });
  const approvedStatus = card.getByRole('status');
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(approvedStatus).toContainText('已批准研究计划 v1，已开启持续推进');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('两种策略的召回率是否有差别');
    await expect(card.getByRole('button', { name: '收起计划' })).toBeVisible();
    await expect(page.getByRole('region', { name: '研究计划批准操作' })).toHaveCount(0);
    await expect(
      page.locator('[data-turn-id="' + r + '"]').getByRole('region', { name: '研究计划提案' }),
    ).toHaveCount(1);
    expect(await card.boundingBox()).toMatchObject({ x: before.x, width: before.width });
  }
  await photos(page, 'plan-approved', approvedStatus);
  await approvedStatus.getByRole('button', { name: /查看工作台当前 PLAN.md/ }).click();
  const planFrame = page.frameLocator('iframe[title^="研发工作台"]');
  await expect(planFrame.getByRole('button', { name: '编辑研究计划' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(chat + '$'));
  const pilot = base + '/autopilot?branch_id=' + b;
  expect((await get(pilot)).active_session.status).toBe('running');
  const { series } = await stage('pause_scene', t, r);
  expect((await get(pilot)).active_session.pending_decisions).toHaveLength(3);
  const wb = '/research/' + t + '?branch=' + b + '&tab=';
  await page.goto(wb + 'brief&doc=plan_md');
  const brief = page.getByRole('region', { name: '实时研发态势看板' });
  await expect(brief).toContainText('推进受阻 · 有 3 项待你拍板');
  await expect(brief).not.toContainText('当前无阻塞');
  await button('编辑研究计划').click();
  const body = page.getByRole('textbox', { name: 'Markdown 正文' });
  await body.fill((await body.inputValue()) + '\n\n## 人工补充\n分别报告事实题与解释题的召回率。');
  const save = await Promise.all([response('/docs'), button('保存文档修订').click()]).then(
    (v) => v[0],
  );
  expect(save.ok()).toBe(true);
  expect((await get(base)).head.state).toMatchObject({ plan_version: 2 });
  const docs = page.getByRole('region', { name: '研发固定文档' });
  await expect(docs).toContainText('PLAN.md v2');
  await photos(page, 'plan-document', docs.getByRole('heading'));
  await page.goto(chat);
  const summary = page.locator('.conversation').getByRole('region', { name: '待你拍板汇总卡' });
  await expect(summary).toContainText('确认验证材料的适用范围');
  const bar = page.locator('.composer-dock').getByRole('region', { name: '持续推进续跑操作' });
  await expect(bar).toContainText('剩余 3 项待拍板');
  await expect(summary.getByRole('article')).toHaveCount(3);
  await expect(page.getByRole('region', { name: '当前研发任务' })).not.toContainText('待推进');
  expect(await summary.evaluate((e) => e.closest('.composer-tray') === null)).toBe(true);
  const option = summary.getByRole('button', { name: '只使用封存的材料' });
  await expect(option).toHaveText('1.只使用封存的材料');
  await option.click();
  await expect(option).toHaveAttribute('aria-pressed', 'true');
  const custom = summary.getByPlaceholder('其他：输入自定义裁决说明或备注（可选）…');
  const choiceBox = (await option.boundingBox())!;
  expect((await custom.boundingBox())!.y).toBeGreaterThanOrEqual(choiceBox.y + choiceBox.height);
  await photos(page, 'decision-summary', summary);
  for (const [title, name, outcome] of [
    ['确认验证材料的适用范围', '标记已解决', 'resolved'],
    ['是否补充更多延时样本', '忽略关闭', 'dismiss'],
  ]) {
    const row = summary.getByRole('article').filter({ hasText: title });
    const note = outcome === 'resolved' ? '只使用封存的材料' : '已核对封存资料';
    if (outcome === 'dismiss') await row.getByPlaceholder('备注（可选）').fill(note);
    const rec = await Promise.all([
      response('/resolve'),
      row.getByRole('button', { name }).click(),
    ]).then((v) => v[0]);
    expect(rec.ok()).toBe(true);
    expect(rec.request().postDataJSON()).toMatchObject({
      resolution: outcome,
      note,
    });
    await expect(row).toHaveCount(0);
    expect(
      (await get(pilot)).active_session.pending_decisions.map((v: { title: string }) => v.title),
    ).not.toContain(title);
  }
  await expect(bar).toContainText('剩余 1 项待拍板');
  await expect(summary.getByRole('article')).toHaveCount(1);
  await expect(summary.getByRole('article').getByRole('button')).toHaveText('审阅评测裁判 ↗');
  expect((await get(pilot)).active_session.pending_decisions).toMatchObject([
    { category: 'lock_verifier', ref_id: series },
  ]);
  await page.goto(wb + 'experiments&series=' + series);
  const tabs = page.getByRole('tablist', { name: '研发工作台视图' });
  await expect(tabs.getByRole('tab', { name: /独立实验/ })).toContainText('1 系列');
  await photos(page, 'workbench-tabs', tabs);
  const pre = page.getByRole('region', { name: '锁裁判前科学性预审' });
  const offline = await Promise.all([
    response('/precheck-verifier'),
    pre.getByRole('button', { name: '运行科学性预审' }).click(),
  ]).then((v) => v[0]);
  expect(offline.ok()).toBe(true);
  expect(await offline.json()).toMatchObject({ status: 'skipped_offline' });
  await expect(pre).toContainText('已跳过（当前为离线模式）');
  await photos(page, 'verifier-precheck', pre);
  await button('锁定评测裁判').click();
  await expect(page.getByRole('dialog')).toContainText('已跳过（当前为离线模式）');
  const locked = await Promise.all([response('/lock'), button('确认锁定评测裁判').click()]).then(
    (v) => v[0],
  );
  expect(locked.ok()).toBe(true);
  expect((await get(pilot)).active_session.pending_decisions).toEqual([]);
  await page.goto(chat);
  await expect(bar).toContainText('全部已处理，可继续推进');
  await summary.getByRole('button', { name: /查看交接单/ }).click();
  const companion = page.frameLocator('iframe[title^="研发工作台"]');
  await expect(companion.getByRole('button', { name: 'HANDOFF.md' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(companion.getByRole('button', { name: '编辑交接文档' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(chat + '$'));
  const review = await stage('evaluation', t, r);
  await page.goto(wb + 'deliveries&delivery=' + review.delivery);
  const audit = page.getByRole('region', { name: '独立验收评审核验摘要' });
  await expect(audit).toContainText('PLAN.md v2');
  await expect(audit.getByText('通过', { exact: true })).toHaveClass(/text-brand/);
  await audit.getByRole('button', { name: '展开逐条核验' }).click();
  await expect(audit).toContainText('抽样清单包含问题、证据来源与核对结论');
  await expect(audit.getByRole('link', { name: '查看查证记录 ↗' })).toHaveAttribute(
    'href',
    '/runs/' + review.child,
  );
  await photos(page, 'evaluation', audit);
  expect(pages).toEqual([]);
  expect(errors).toEqual([]);
  expect(servers).toEqual([]);
  console.log('pageerror=0 console.error=0 5xx=0 horizontalOverflow=0');
});
