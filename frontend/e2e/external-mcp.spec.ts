import { test, expect, type Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';

test('G08 G09 真实桌面接入、受控送评与撤销后的静态来源', async ({ page, request }) => {
  const fixture = JSON.parse(readFileSync(process.env.EXEC56_FIXTURE_FILE!, 'utf8'));
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console.error');
  });
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  const overview = async () => (await request.get('/api/external-mcp/overview')).json();
  const panel = page.locator('#external-mcp');
  const dialog = page.getByRole('dialog');
  const button = (name: string | RegExp) =>
    panel.getByRole('button', { name, exact: typeof name === 'string' });
  const toggle = (name: RegExp) => panel.getByRole('switch', { name });
  const viewport = (width: number) =>
    page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
  async function fit(where: Locator) {
    await expect
      .poll(() =>
        where.evaluate(
          (el) =>
            document.documentElement.scrollWidth <= innerWidth &&
            el.scrollWidth <= el.clientWidth + 1 &&
            el.getBoundingClientRect().right <= innerWidth + 1,
        ),
      )
      .toBe(true);
  }
  async function mobileDialog(receipt = false) {
    await dialog.waitFor();
    await fit(dialog);
    if (!receipt) {
      const border = await dialog
        .locator('fieldset')
        .evaluate((fieldset) => getComputedStyle(fieldset).borderTopWidth);
      expect(border).toBe('0px');
    }
    expect(
      await dialog.evaluate(
        (el) =>
          Array.from(el.querySelectorAll('button')).every(
            (b) => b.getBoundingClientRect().height >= 36,
          ) && Array.from(el.children).every((c) => c.scrollWidth <= c.clientWidth + 1),
      ),
    ).toBe(true);
  }
  async function shot(name: string, width: number, target: Locator, container: Locator) {
    await viewport(width);
    await target.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await fit(container);
    // 截图前只检查布尔结果。客户端行的短前缀也遮挡，不把明文带入断言输出。
    expect(
      await page.evaluate(
        () =>
          !document.querySelector('dialog[open]') &&
          !/rwm_[a-f0-9]{64}/.test(document.body.textContent ?? ''),
      ),
    ).toBe(true);
    await page.screenshot({
      path:
        '/workspace/artifacts/verification/current/screenshots/exec56-' +
        name +
        '-' +
        width +
        '.png',
      animations: 'disabled',
      mask: [panel.locator('code').filter({ hasText: /rwm_/ })],
      maskColor: '#e5e7eb',
    });
  }
  const label = 'dot 桌面端';
  await viewport(390);
  await page.goto('/system#external-mcp');
  await expect(page.getByRole('tab', { name: '外部接入与策略', selected: true })).toBeVisible();
  await toggle(/已关闭/).click();
  await expect(toggle(/已开启/)).toBeChecked();
  await button('复制地址').click();
  await expect(panel.getByText('已复制', { exact: true })).toBeVisible();
  await button('签发第一个客户端').click();
  await mobileDialog();
  const field = dialog.getByRole('textbox', { name: /客户端名称/ });
  await field.fill(label);
  await field.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(dialog).toBeVisible();
  await toggle(/第二层/).click();
  await toggle(/第三层/).click();
  await button('生成一次性凭证').click();
  await button('我已妥善保存并关闭').waitFor();
  await mobileDialog(true);
  const token = (await dialog.locator('code').first().textContent()) ?? '';
  expect(/^rwm_[a-f0-9]{64}$/.test(token)).toBe(true);
  await button('复制凭证').click();
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(async () => (await clipboard()) === token).toBe(true);
  const tabs = dialog.getByRole('tab');
  expect(await tabs.count()).toBe(4);
  for (const [i, fragment] of [
    'serverUrl',
    'agy mcp add',
    'codex mcp add',
    'rw-bridge',
  ].entries()) {
    await tabs.nth(i).click();
    const snippet = await dialog.getByRole('tabpanel').innerText();
    expect(snippet.includes(fragment) && snippet.includes(token)).toBe(true);
    await button('复制片段').click();
    await expect.poll(async () => (await clipboard()) === snippet).toBe(true);
  }
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await button('我已妥善保存并关闭').click();
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        !/rwm_[a-f0-9]{64}/.test(
          [
            document.body.textContent,
            location.href,
            JSON.stringify(localStorage),
            JSON.stringify(sessionStorage),
          ].join(' '),
        ),
    ),
  ).toBe(true);

  // 与浏览器会话分开从桌面端直连，避免把授权头放入浏览器或测试报告。
  let id = 0;
  async function call(name: string, args: object, denied = false) {
    const response = await fetch('http://127.0.0.1:8001/api/workbench-mcp', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-03-26',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    expect(response.status).toBe(200);
    const { result } = await response.json();
    expect(Boolean(result.isError), name).toBe(denied);
    return JSON.parse(result.content[0].text);
  }
  expect((await call('search_knowledge', { query: '检索评测基线' })).items.length).toBeGreaterThan(
    0,
  );
  expect(
    (
      await call(
        'get_experiment_series',
        { series_id: fixture.direct, include_verifier: true },
        true,
      )
    ).error_code,
  ).toBe('verifier_locked_forbidden');
  const draft = await call('create_knowledge_draft', {
    idempotency_key: 'draft',
    operations: [
      {
        action: 'create',
        title: '候选重排的评测记录',
        body: '在相同验证集上对比召回数量，保留各组耗时与命中记录。',
      },
    ],
  });
  expect(draft.status).toBe('draft');
  const submit = (series: string) =>
    call('submit_experiment_candidate', {
      series_id: series,
      task_id: fixture.task,
      idempotency_key: series,
      hypothesis_delta: '增加候选数量，观察召回率变化',
      experiment_script: 'count = 20\nprint(count)\n',
    });
  const direct = await submit(fixture.direct);
  expect(direct.status).toBe('approved');
  await button('编辑权限').click();
  await mobileDialog();
  await toggle(/送评前/).click();
  const read = dialog.getByRole('textbox', { name: /单客户端读限流/ });
  await read.fill('e');
  await button('保存修改').click();
  await expect(read).toBeFocused();
  await read.fill('90');
  await button('保存修改').click();
  await expect(dialog).toHaveCount(0);
  expect((await overview()).clients[0]).toMatchObject({
    read_rpm_override: 90,
    write_rpm_override: null,
    require_experiment_approval: true,
  });
  const pending = await submit(fixture.review);
  expect(pending.status).toBe('awaiting_approval');
  // 真实读取超过一页，验证翻页使用的是服务端游标。
  for (let n = 0; n < 26; n++) await call('list_research_tasks', { limit: 1 });
  await page.getByRole('button', { name: '重新检查' }).click();
  await page.getByRole('tab', { name: /运行与模型健康/ }).click();
  const summaryLink = page.locator('a[href="/system?tab=integrations#external-mcp"]');
  await expect(summaryLink.locator('..')).toContainText('近 24h 调用 31 / 拦截 1');
  await summaryLink.click();
  await expect(panel).toBeInViewport();
  await button(/立即筛查异常/).click();
  const audit = panel.getByRole('table');
  await expect(audit).toContainText('防作弊拦截：评测裁判已锁定');
  await expect(toggle(/仅看被拦截/)).toBeChecked();
  await expect(audit.getByRole('row')).toHaveCount(2);
  expect(
    await audit.evaluate((el) => el.parentElement!.scrollWidth > el.parentElement!.clientWidth),
  ).toBe(true);
  expect(
    await panel.evaluate((el) =>
      Array.from(el.querySelectorAll('button'))
        .filter((b) => b.offsetWidth)
        .every((b) => b.offsetHeight >= 36),
    ),
  ).toBe(true);
  await expect(panel.getByText('已更新客户端权限与限流')).toHaveCount(0);
  await expect(panel.getByText('已复制', { exact: true })).toHaveCount(0);
  await shot('system', 1440, panel, panel);
  await shot('system', 390, page.locator('#external-audit'), panel);
  await toggle(/仅看被拦截/).click();
  await button('加载更多审计记录').click();
  await expect(panel.getByText('当前已加载 31 条记录')).toBeVisible();
  await panel.getByLabel('按接入场景筛选').click();
  await page.getByRole('option', { name: '委派编码' }).click();
  await expect(panel.getByText('当前筛选条件下无匹配记录')).toBeVisible();
  await expect(button('清空审计')).toBeEnabled();
  await button('清除筛选查看全部').click();
  await panel.getByLabel('按客户端筛选').click();
  await page.getByRole('option', { name: label }).click();
  await button('刷新').click();
  await expect(audit).toContainText(label);
  await button('暂停').click();
  await expect(button('恢复')).toBeVisible();
  expect((await overview()).clients[0].status).toBe('paused');
  await button('恢复').click();
  await expect(button('暂停')).toBeVisible();
  expect((await overview()).clients[0].status).toBe('active');
  await button('限流与审计保留').click();
  await mobileDialog();
  await dialog.getByRole('textbox', { name: /审计保留天数/ }).fill('14');
  await button('保存设置').click();
  await expect(panel.getByText(/审计保留 14 天/)).toBeVisible();
  await button('撤销').click();
  await mobileDialog();
  const confirm = dialog.getByPlaceholder('请输入上方完整客户端名称');
  await confirm.fill(label + ' ');
  await expect(button('确认撤销凭证')).toBeDisabled();
  await confirm.fill(label);
  await button('确认撤销凭证').click();
  await expect(panel.getByLabel('按客户端筛选')).toHaveText('全部客户端');
  await expect(panel.getByText('尚未签发外部接入客户端')).toBeVisible();
  await expect(audit).toContainText(label);
  await button('清空审计').click();
  await mobileDialog();
  await button('确认清空审计').click();
  await expect(panel.getByText('已清空 31 条审计记录')).toBeVisible();
  await expect(panel.getByText('暂无外部调用审计记录')).toBeVisible();
  expect((await overview()).stats_24h.total_calls).toBe(0);
  for (const [series, attempt] of [
    [fixture.direct, direct.attempt_id],
    [fixture.review, pending.attempt_id],
  ]) {
    await page.goto(
      '/research/' +
        fixture.task +
        '/experiments?' +
        new URLSearchParams({ branch: fixture.branch, series, attempt }),
    );
    const source = page.getByText('来源：' + label, { exact: true });
    await expect(source).toHaveCount(2);
    await expect(page.getByRole('table').getByText('来源：' + label)).toBeVisible();
    await expect(page.locator('header').getByText('来源：' + label)).toBeVisible();
    if (series === fixture.review)
      for (const width of [1440, 390])
        await shot(
          'experiments',
          width,
          source.first(),
          source.first().locator('xpath=ancestor::table/../..'),
        );
  }
  await page.goto('/knowledge/reviews');
  const article = page.getByRole('article').filter({ hasText: '候选重排的评测记录' });
  await expect(article).toContainText('外部来源：' + label);
  await fit(article);
  await article.getByRole('link', { name: /审阅草稿/ }).click();
  await expect(page).toHaveURL(new RegExp(draft.review_url + '$'));
  const source = page.getByText('外部来源：' + label);
  await expect(source).toBeVisible();
  await expect(page.getByText(/提交的待审草稿，需人工核对后手动发布/)).toBeVisible();
  for (const width of [1440, 390])
    await shot('reviews', width, source, page.locator('.review').first());
  expect(errors).toEqual([]);
});
