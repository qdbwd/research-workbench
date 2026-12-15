import { expect, test, type Page } from '@playwright/test';

const outputDirectory = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '/workspace/artifacts/verification/exec12/screenshots';
const goal = '支付网关高可用架构压测与容灾方案调研';
const question = '下游通道超时级联雪崩熔断阈值';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function capture(page: Page, label: string, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: outputDirectory + '/' + label + '-' + width + '.png',
    fullPage: !await page.getByRole('dialog').count(),
    animations: 'disabled',
    // Keep the map's native scroll track without letting the page scrollbar shrink the PNG.
    style: 'html { scrollbar-width: none } html::-webkit-scrollbar { display: none }',
  });
}

for (const width of [1440, 390]) {
  test('batch B real offline workbench, map follow-up, chat output and three delivery exits at ' + width, async ({ page, request }) => {
    test.setTimeout(95000);
    await page.setViewportSize({ width, height: width === 1440 ? 980 : 844 });
    const conversation = await (await request.post('/api/conversations', { data: { title: goal } })).json();
    const task = await (await request.post('/api/conversations/' + conversation.id + '/research-task', {
      data: { auto_run: false, operation_id: 'exec11-start', goal },
    })).json();
    const research = '/research/' + task.id;
    const api = '/api/research-tasks/' + task.id;
    const map = await request.post(api + '/map', { data: {
      operation_id: 'exec11-node', expected_control_version: task.control_version, expected_revision_id: task.head.id,
      operation: { action: 'save', node: {
        question, status: 'investigating',
        criteria: '核对生产前固定压测记录',
        conclusion: '根据当前证据保留 100ms 验证窗口。',
        details: '**压测摘录**记录了限流恢复时间。',
      } },
    } });
    expect(map.ok(), await map.text()).toBe(true);
    const first = await map.json();
    const nodeId = first.map.nodes[0].id;
    const sibling = await request.post(api + '/map', { data: {
      operation_id: 'exec11-sibling', expected_control_version: task.control_version,
      expected_revision_id: first.map.revision_id,
      operation: { action: 'save', node: {
        question: 'Redis Sentinel 切换窗口与幂等边界', status: 'needs_review',
        criteria: '比较切换窗口和恢复指标', conclusion: '仍需核对固定故障复盘。',
      } },
    } });
    expect(sibling.ok(), await sibling.text()).toBe(true);
    let head = (await sibling.json()).map.revision_id;
    for (let index = 1; index <= 9; index++) {
      const added = await request.post(api + '/map', { data: {
        operation_id: 'exec12-scroll-node-' + index,
        expected_control_version: task.control_version, expected_revision_id: head,
        operation: { action: 'save', node: {
          question: '压测核对主题 ' + index, criteria: '核对故障触发条件和恢复窗口',
          conclusion: '整理固定压测结果，比较日常流量与峰值窗口。',
        } },
      } });
      expect(added.ok(), await added.text()).toBe(true);
      head = (await added.json()).map.revision_id;
    }

    await page.goto(research);
    const tabs = page.getByRole('tablist', { name: '研发工作台视图' });
    await expect(tabs.getByRole('tab')).toHaveCount(5);
    const selectedTab = tabs.getByRole('tab', { selected: true });
    await expect(selectedTab).toHaveCSS('border-top-width', '0px');
    await expect(selectedTab).toHaveCSS('border-left-width', '0px');
    await expect(selectedTab).toHaveCSS('border-bottom-color', 'rgb(34, 93, 77)');
    await expect(page.getByRole('region', { name: '研发阶段进展' })).toBeVisible();
    await expect(page.getByRole('button', { name: '让助手补全空白项' })).toBeEnabled();
    await capture(page, 'workbench-brief', width);

    await page.getByRole('button', { name: '阶段纠偏与任务偏好' }).click();
    const focus = page.getByRole('dialog', { name: '阶段纠偏与任务偏好' });
    await expect(focus.getByRole('button', { name: /助手自动推进/ })).toHaveAttribute('aria-pressed', 'true');
    await focus.getByRole('button', { name: /手动指定并锁定阶段/ }).click();
    await focus.getByRole('button', { name: /验证核查/ }).click();
    await expect(focus.getByRole('button', { name: /@deep-research$/ })).toHaveCount(0);
    await focus.getByLabel(/本任务补充指令/).fill('优先核对生产前压测原始数据。');
    await capture(page, 'stage-preferences', width);
    await focus.getByRole('button', { name: /展开完整提示词/ }).click();
    await expect(focus.getByText(/【阶段定位：验证核查/)).toBeVisible();
    await capture(page, 'stage-prompt', width);
    await focus.getByRole('button', { name: '保存设置' }).click();
    await expect(focus).toHaveCount(0);

    await tabs.getByRole('tab', { name: /^独立实验/ }).click();
    await expect(page.getByRole('heading', { name: /^实验系列/ })).toBeVisible();
    await tabs.getByRole('tab', { name: /^分支与提交/ }).click();
    await expect(page.getByRole('heading', { name: /当前工作区相对.*初始进展/ })).toBeVisible();
    await expect(page.getByRole('region', { name: /研究地图议题/ }).getByText(question, { exact: true })).toBeVisible();
    await expect(page.getByText(/压测摘录.*记录了限流恢复时间/)).toBeVisible();
    await capture(page, 'commit-working-diff', width);

    await page.goto(research + '?tab=map&node=' + nodeId);
    const detail = page.getByRole('heading', { name: question, exact: true });
    await expect(detail).toBeVisible();
    await expect(page.getByRole('form', { name: '编辑研究主题' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /展开 Markdown 原文摘录/ })).toHaveCount(0);
    await expect(page.getByText('压测摘录', { exact: true })).toBeVisible();
    const quickStatus = page.getByRole('combobox', { name: '快捷修改主题状态' });
    await expect(quickStatus).toBeVisible();
    const tree = page.getByRole('region', { name: '研发地图', exact: true });
    const treePanel = page.getByRole('heading', { name: '研究主题', exact: true }).locator('..');
    await expect.poll(() => tree.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    const treeBounds = (await tree.boundingBox())!;
    const panelBounds = (await treePanel.boundingBox())!;
    expect(panelBounds.x + panelBounds.width - treeBounds.x - treeBounds.width).toBeLessThanOrEqual(2);
    await capture(page, 'map-reading-tree', width);
    await quickStatus.click();
    await page.getByRole('option', { name: '待复核', exact: true }).click();
    await expect(quickStatus).toContainText('待复核');
    await page.getByRole('button', { name: '导图视图' }).click();
    const graph = page.getByRole('region', { name: '研究拓扑导图' });
    await expect(graph.getByRole('button', { name: new RegExp(question) })).toHaveAttribute('aria-pressed', 'true');
    if (width === 390) expect(await graph.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await capture(page, 'map-graph', width);
    await page.getByRole('button', { name: '编辑主题', exact: true }).click();
    const editor = page.getByRole('form', { name: '编辑研究主题' });
    await editor.getByRole('textbox', { name: '结论', exact: true }).fill('采用 100ms 限流窗口并继续核查。');
    await capture(page, 'map-editing', width);
    await editor.getByRole('button', { name: '保存修改' }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByText('采用 100ms 限流窗口并继续核查。', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: '在聊天中追问' }).click();
    await expect(page.getByText('追问地图议题：' + question)).toBeVisible();
    await capture(page, 'chat-followup', width);
    await page.getByRole('button', { name: '移除地图追问锚点' }).click();
    await expect(page.getByText('追问地图议题：' + question)).toHaveCount(0);
    const chatPath = '/chat/' + conversation.id;
    await page.goto(chatPath + '?followup_node=missing-node&keep=1');
    await expect(page).toHaveURL(new RegExp(chatPath + '\\?keep=1$'));
    await page.goto(chatPath + '?followup_node=' + nodeId);
    const text = page.getByRole('textbox', { name: '发送给研发助手的消息' });
    await text.fill('请复核这个限流窗口。');
    let acceptedRun: { id: string } | undefined;
    let submitted = 0;
    const messageRoute = '**/api/conversations/' + conversation.id + '/messages';
    await page.route(messageRoute, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      submitted++;
      const message = route.request().postDataJSON().content;
      expect(message).toContain('节点 ID：' + nodeId);
      expect(message).toContain('状态：待复核');
      expect(message).toContain('采用 100ms 限流窗口并继续核查。');
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      acceptedRun = await result.json();
      await route.abort('failed');
    });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => acceptedRun).toBeDefined();
    await page.reload();
    await expect(page).toHaveURL(new RegExp(chatPath + '$'));
    expect(submitted).toBe(1);
    expect(acceptedRun).toBeDefined();
    await page.unroute(messageRoute);
    const run = acceptedRun!;
    const executed = await request.post('/api/__offline/research-delivery/' + run.id + '?with_evidence=true&map_node_id=' + nodeId);
    expect((await executed.json()).outcome?.kind).toBe('research_delivery');

    const summaryUrl = '/api/runs/' + run.id + '/summary';
    let requests = 0;
    page.on('request', (event) => { if (event.url().endsWith(summaryUrl)) requests++; });
    await page.goto('/chat/' + conversation.id);
    const reply = page.getByRole('article').filter({ hasText: '核心诊断精要' });
    await expect(reply.getByText('落地建议精要', { exact: true })).toBeVisible();
    await expect(reply.getByText('固定压测结论', { exact: true })).toBeVisible();
    await expect(reply.getByText('复核候选与最终上下文，再决定是否重排。', { exact: true })).toBeVisible();
    await expect(reply.getByRole('link', { name: '固定压测样本' })).toBeVisible();
    await expect(reply.getByRole('link', { name: '查看研发成果', exact: true })).toHaveCount(0);
    await expect(reply.getByRole('link', { name: '固定研究版本', exact: true })).toHaveCount(0);
    if (width === 390) await reply.getByText('核心诊断精要', { exact: true })
      .evaluate((element) => element.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await capture(page, 'chat-delivery-conclusions', width);
    const card = page.getByRole('region', { name: '本次产出与变更' });
    await expect(card).toContainText('1 份研发成果');
    expect(requests).toBe(0);
    await capture(page, 'chat-output-collapsed', width);
    await card.getByRole('button', { name: '展开', exact: true }).click();
    await expect(card.getByRole('link', { name: '查看成果', exact: true })).toBeVisible();
    expect(requests).toBe(1);
    await capture(page, 'chat-output-expanded', width);
    await card.getByRole('button', { name: '预览简摘' }).click();
    await expect(card.getByText('核心诊断简摘', { exact: true })).toBeVisible();
    await expect(card.locator('strong', { hasText: '固定压测结论' })).toBeVisible();
    await expect(card.getByRole('link', { name: '固定压测样本' })).toBeVisible();
    await capture(page, 'chat-delivery-diagnosis', width);
    await card.getByRole('link', { name: '查看成果', exact: true }).click();
    const preview = page.getByRole('region', { name: '资料查看器' });
    await expect(preview.getByRole('heading', { name: '定位检索与生成故障' })).toBeVisible();
    await expect(preview.locator('strong', { hasText: '固定压测结论' })).toBeVisible();
    await preview.getByRole('link', { name: '全屏打开' }).click();
    const report = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '定位检索与生成故障' }) });
    await expect(report.locator('strong', { hasText: '固定压测结论' })).toBeVisible();
    await expect(report.locator('.markdown').getByRole('link', { name: '固定压测样本' })).toBeVisible();
    await report.locator('.markdown').getByRole('link', { name: '固定压测样本' }).click();
    const evidence = page.getByRole('region', { name: '资料查看器' });
    await expect(evidence.getByText(/100ms 以内完成限流/)).toBeVisible();
    await capture(page, 'delivery-evidence', width);
    await evidence.getByRole('button', { name: width === 390 ? '返回成果' : '收起右侧分栏' }).click({ timeout: 8000 });
    await report.getByRole('button', { name: /查看支撑本成果的研究地图快照/ }).click();
    await expect(report.getByText('冻结研究地图快照 · 只读')).toBeVisible();
    const snapshot = report.getByRole('link', { name: new RegExp(question) });
    await expect(snapshot).toHaveCSS('display', 'flex');
    await expect(snapshot).toHaveCSS('align-items', 'flex-start');
    await expect(snapshot.getByText('已解决', { exact: true })).toBeVisible();
    await expect(snapshot.getByText(/^固定压测已核对/)).toHaveCSS('-webkit-line-clamp', '4');
    await capture(page, 'delivery-map-snapshot', width);
    await report.getByRole('link', { name: /在研究地图中打开只读视图/ }).click();
    await expect(page.getByText(/冻结研究地图快照.*只读/)).toBeVisible();
    await expect(page.getByRole('button', { name: '编辑主题' })).toHaveCount(0);
    await page.goBack();
    await expect(report.getByRole('button', { name: /通过验收/ })).toBeVisible();
    await expect(tabs.getByText('1 待验收', { exact: true })).toHaveCSS('background-color', 'rgb(180, 83, 9)');
    const acceptNote = report.getByPlaceholder('验收备注（可选，同步作为里程碑提交说明；留空可直接通过验收）');
    await expect(acceptNote).toBeVisible();
    await capture(page, 'delivery-review', width);
    if (width === 1440) await acceptNote.fill('固定压测样本已核对。');
    const review = page.waitForResponse((response) => response.url().endsWith('/review') && response.request().method() === 'POST');
    await report.getByRole('button', { name: /通过验收/ }).click();
    const reviewResponse = await review;
    expect(reviewResponse.request().postDataJSON().reason).toBe(width === 1440 ? '固定压测样本已核对。' : undefined);
    expect((await reviewResponse.json()).acceptance_commit_id).toBeTruthy();
    await expect(report.getByRole('button', { name: /一键转为知识库草稿/ })).toBeVisible();
    await capture(page, 'delivery-accepted', width);
    await tabs.getByRole('tab', { name: /^分支与提交/ }).click();
    await expect(
      page.getByRole('button', {
        name: width === 1440 ? /验收里程碑：固定压测样本已核对/ : /验收里程碑.*定位检索/,
      })
    ).toBeVisible();
    await expect(page.getByRole('button', { name: '提交当前变更', exact: true })).toBeDisabled();
    await expect(page.getByText('✓ 工作区干净', { exact: true })).toBeVisible();
    await capture(page, 'commit-acceptance', width);
    await tabs.getByRole('tab', { name: /^研发成果/ }).click();
    await expect(report.getByRole('button', { name: /一键转为知识库草稿/ })).toBeVisible();

    await page.getByRole('link', { name: '转为知识库草稿', exact: true }).click();
    const draftDialog = page.getByRole('dialog', { name: '转为知识库草稿' });
    await draftDialog.getByRole('button', { name: '转为草稿' }).click();
    await expect(draftDialog).toHaveCount(0);
    await expect(report.getByText('已保存为知识库草稿，可前往审阅。')).toBeVisible();
    await expect(report.getByRole('link', { name: /前往审阅草稿/ }).first()).toHaveAttribute('href', /\/knowledge\/reviews\/.+/);
    const completedBanner = page.locator('div').filter({ has: page.locator('strong', { hasText: '本轮研发已验收完成' }) }).last();
    await expect(completedBanner.getByRole('link', { name: /前往审阅草稿/ })).toHaveAttribute('href', /\/knowledge\/reviews\/.+/);
    const downloadEvent = page.waitForEvent('download');
    await report.getByRole('button', { name: /下载 .md/ }).last().click();
    expect((await downloadEvent).suggestedFilename()).toBe('定位检索与生成故障.md');
    await report.getByRole('button', { name: /基于本次验收开启新一轮研发/ }).click();
    const fork = page.getByRole('dialog', { name: '基于本次验收开启新一轮研发' });
    await fork.getByRole('textbox', { name: '新分支名称' }).fill('复核限流与容灾窗口');
    await capture(page, 'delivery-restart', width);
    await fork.getByRole('button', { name: '创建分支并开启新一轮' }).click();
    await expect(fork).toHaveCount(0);
    await expect.poll(async () => (await (await request.get(api)).json()).write_branch_name).toBe('复核限流与容灾窗口');
    await expect.poll(async () => (await (await request.get(api)).json()).status).toBe('open');
  });
}
