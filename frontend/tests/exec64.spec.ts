import { expect, test, type Page } from '@playwright/test';

async function capture(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    if (name === 'diagnostics') {
      const panel = page.locator('#run-diagnostics');
      await panel.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
      await expect(panel.getByRole('button', { name: /查看第 1 次模型请求/ })).toBeInViewport();
    }
    await expect
      .poll(() =>
        page.evaluate(() =>
          Math.max(
            document.documentElement.scrollWidth,
            ...Array.from(
              document.querySelectorAll('main'),
              (el) => el.scrollWidth - el.clientWidth + innerWidth,
            ),
          ),
        ),
      )
      .toBeLessThanOrEqual(width);
    await page.screenshot({
      path: `../artifacts/verification/current/screenshots/exec64-${name}-${width}.png`,
      animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

function watch(page: Page) {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('历史失败不加黄标，审批与暂停计入需确认，筛选和行操作一致', async ({ page, request }) => {
  const errors = watch(page);
  const counts = async () => (await (await request.get('/api/activity')).json()).counts;
  const base = (await counts()).attention;
  expect(base).toBe(0);
  expect((await request.post('/api/__offline/exec14/64')).ok()).toBeTruthy();
  const all = await (await request.get('/api/activity/runs?view=all&limit=100')).json();
  expect(all.items.some((row: { status: string }) => row.status === 'failed')).toBe(true);
  expect((await counts()).attention).toBe(0);
  await page.goto('/system?tab=runs');
  const filter = page.getByRole('group', { name: '任务筛选' });
  const tab = page.getByRole('tab', { name: /运行记录/ });
  await expect(filter.getByRole('button', { name: /^全部 \d/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(tab).toHaveText('运行记录');
  const chat = await (
    await request.post('/api/conversations', { data: { title: '待确认的材料整理' } })
  ).json();
  const run = await (
    await request.post(`/api/conversations/${chat.id}/messages`, {
      data: {
        content: '整理支付网关验收材料，列出尚未确认的验收条件',
        request_key: crypto.randomUUID(),
      },
    })
  ).json();
  const seed = await (await request.post('/api/__offline/application-activity-seed')).json();
  try {
    expect((await counts()).attention).toBe(4);
    expect((await (await request.post(`/api/runs/${run.id}/pause`)).json()).status).toBe('paused');
    expect((await counts()).attention).toBe(5);
    await page.reload();
    await expect(tab).toContainText('5');
    await expect(filter.getByRole('button')).toHaveCount(3);
    await expect(page.getByRole('button', { name: '刷新任务列表' })).toHaveCount(0);
    await filter.getByRole('button', { name: '需确认 5' }).click();
    await expect(page.locator(`article a[href="/runs/${seed.approval}"]`)).toHaveText('查看详情');
    await expect(page.locator(`article a[href="/runs/${run.id}"]`)).toHaveText('查看详情');
    const rows = page.getByRole('article');
    await expect(rows).toHaveCount(5);
    for (const row of await rows.all()) {
      const actions = row
        .locator('a,button')
        .filter({ hasText: /标为已读|回到对话|复盘记录|查看详情/ });
      await expect(actions.last()).toHaveText('查看详情');
      for (const button of await actions.all()) {
        await expect(button).toHaveCSS('border-top', '1px solid rgb(229, 231, 235)');
        await expect(button).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      }
    }
    await capture(page, 'runs');
    await page.getByLabel('运行类型').click();
    await page.getByRole('option', { name: '仅后台复盘任务' }).click();
    await expect(filter).not.toContainText(/\d/);
    await filter.getByRole('button', { name: '进行中' }).click();
    await expect(page.getByText('暂无匹配记录')).toBeVisible();
    await capture(page, 'filtered');
    expect(errors).toEqual([]);
  } finally {
    expect((await request.post(`/api/runs/${run.id}/cancel`)).ok()).toBeTruthy();
    expect(
      (await request.delete('/api/__offline/application-activity-seed/' + seed.token)).ok(),
    ).toBeTruthy();
  }
});

test('真实账本摘要与完整导出，排障按需加载且兼容旧地址', async ({ page, request }) => {
  const errors = watch(page);
  const runs = await (await request.get('/api/runs')).json();
  const { id } = runs.find((item: { task: string }) => item.task === '整理共享预算规则，先预览');
  const api = '/api/runs/' + id;
  const run = await (await request.get(api)).json();
  expect(run.model_usage.total_tokens).toBe(131082);
  const reads: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes(api + '/records')) reads.push(req.url());
  });
  await page.goto('/runs/' + id);
  const summary = page.getByRole('region', { name: '任务摘要' });
  await expect(summary).toContainText(/耗时.*秒.*模型调用 1 次.*共 131,082 tokens.*工具调用/);
  await expect(page.getByRole('tab', { name: /概览与产出|深度诊断/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '导出诊断 JSON' })).toHaveAttribute(
    'href',
    api + '/export',
  );
  await expect(page.getByRole('region', { name: '任务产出与活动' })).toBeVisible();
  await capture(page, 'detail');
  expect(reads).toEqual([]);
  await page.getByRole('button', { name: '展开排障详情' }).click();
  const panel = page.locator('#run-diagnostics');
  await expect(panel.getByRole('button', { name: /查看第 1 次模型请求/ })).toBeVisible();
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((url) => url.endsWith('/records?after=0'))).toBe(true);
  await expect(panel).not.toContainText(/底层事件流|上一页事件|下一页事件|状态流转事件/);
  await panel.scrollIntoViewIfNeeded();
  await capture(page, 'diagnostics');
  const exported = await (await request.get(api + '/export')).json();
  const kinds = exported.events.map((event: { kind: string }) => event.kind);
  // 除了 1004 条调度与流式事件，隔离样本还会记录真实的来源读取。
  expect(kinds.filter((kind: string) => kind !== 'source_read')).toHaveLength(1004);
  expect(kinds).toEqual([
    'queued',
    'started',
    'source_read',
    ...Array(1001).fill('model_delta'),
    'finished',
  ]);
  expect(exported.events.at(-1)).toMatchObject({ sequence: 1005, kind: 'finished' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const suffix of ['/diagnostics', '?diagnostics=1']) {
    await page.goto('/runs/' + id + suffix);
    await expect(panel.getByRole('button', { name: '收起排障详情' })).toBeVisible();
    await expect(panel).toBeInViewport();
    await panel.getByRole('button', { name: '收起排障详情' }).click();
    await expect(panel.getByRole('button', { name: /查看第 1 次模型请求/ })).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('五个配置入口隐藏内部计数，旧修订写入仍返回 409', async ({ page, request }) => {
  const errors = watch(page);
  const role = await request.post('/api/subagents', {
    data: {
      name: 'audit-64',
      display_name: '材料核对员',
      description: '审核证据',
      system_prompt: '核对原文与摘要。',
    },
  });
  expect(role.ok()).toBeTruthy();
  const saved = await role.json();
  const mcp = await request.post('/api/mcp/connections', {
    data: {
      name: '本地核对服务',
      config: {
        transport: 'stdio',
        command: '/workspace/.venv/bin/python',
        args: ['/workspace/tests/fixtures/mcp_probe.py'],
      },
    },
  });
  expect(mcp.ok()).toBeTruthy();
  const memory = await (
    await request.post('/api/memories', {
      data: { content: '核对时给出原始出处。', scope: 'global', category: 'preference' },
    })
  ).json();
  for (const [path, text] of [
    ['tools', '管理全部工具'],
    ['skills', 'code-documentation'],
    ['mcp', '本地核对服务'],
    ['subagents', '材料核对员'],
    ['memories', '核对时给出原始出处。'],
  ]) {
    await page.goto('/' + path);
    await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/当前配置修订|(?:^|· )修订 \d+|^r\d+$/)).toHaveCount(0);
    if (path === 'mcp')
      await expect(page.getByText('stdio 预装锁定', { exact: true }).first()).toBeVisible();
    if (path === 'memories') {
      const card = page.locator('article').filter({ hasText: text });
      await card.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(card).not.toContainText('乐观锁');
      await card.getByRole('button', { name: '来源与修订' }).click();
      await expect(card.getByText(/修订 r1/)).toBeVisible();
    }
    await capture(page, path);
  }
  const policy = await (await request.get('/api/tools/policy')).json();
  const skills = await (await request.get('/api/skills')).json();
  const skill = skills.find((item: { name: string }) => item.name === 'code-documentation');
  const connection = await mcp.json();
  for (const [url, data] of [
    [
      '/api/skills/code-documentation/protection',
      { expected_revision: skill.revision + 1, protection_level: 'pinned' },
    ],
    [
      '/api/tools/policy',
      { expected_revision: policy.revision + 1, enabled: { 'builtin:read_source': false } },
    ],
    ['/api/subagents/' + saved.id, { expected_revision: saved.revision + 1, description: '冲突' }],
    [
      '/api/mcp/connections/' + connection.id,
      { expected_revision: connection.revision + 1, enabled: false },
    ],
    ['/api/memories/' + memory.id, { expected_revision: memory.revision + 1, content: '冲突' }],
  ] as const)
    expect((await request.patch(url, { data })).status(), url).toBe(409);
  expect(errors).toEqual([]);
});
