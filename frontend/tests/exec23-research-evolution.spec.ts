import { expect, test, type Page } from '@playwright/test';
import { chooseSelect } from './choose-select';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/exec23/screenshots';
const hint = '已自动加载本分支的 RESEARCH_RULES.md、HANDOFF.md 与研究地图目录，直接输入即可继续。';

async function capture(page: Page, scene: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    await page.screenshot({ path: `${screenshots}/exec23-${scene}-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('EXEC-23 分支新会话、历史只读、双文档与 ZIP', async ({ page }) => {
  const chat = await (await page.request.post('/api/conversations', { data: { title: '研发分支会话' } })).json();
  const task = await (await page.request.post(`/api/conversations/${chat.id}/research-task`, {
    data: { operation_id: 'exec23-start', goal: '验证搜索排序的延时与准确度', auto_run: false },
  })).json();
  const base = `/api/research-tasks/${task.id}`;
  const branch = `${base}/branches/${task.main_branch_id}`;
  await page.goto(`/research/${task.id}`);
  await expect(page.getByRole('heading', { name: '研发固定文档' })).toBeVisible();
  await page.getByRole('button', { name: 'HANDOFF.md', exact: true }).click();
  await page.getByRole('button', { name: '编辑交接文档', exact: true }).click();
  const docs = page.getByRole('dialog');
  await docs.getByRole('textbox', { name: 'Markdown 正文' }).fill('# 当前交接\n先核对搜索排序的旧延时样本。');
  await docs.getByRole('button', { name: '保存文档修订' }).click();
  await expect(page.getByText(/先核对搜索排序的旧延时样本/)).toBeVisible();
  await capture(page, 'fixed-docs');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: '导出当前分支 Markdown (.zip)', exact: true }).last().click();
  expect((await download).suggestedFilename()).toBe('main.zip');

  const preview = await (await page.request.get(branch + '/commit-preview')).json();
  const commit = await (await page.request.post(branch + '/commits', {
    data: { operation_id: 'exec23-save', message: '研发基线', preview_hash: preview.preview_hash },
  })).json();
  const fork = await (await page.request.post(base + '/branches', {
    data: { operation_id: 'exec23-fork', source_commit_id: commit.id, name: '排序优化' },
  })).json();
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
  await chooseSelect(page.getByRole('combobox', { name: '选择查看分支' }), fork.id);
  await page.getByRole('button', { name: '切换为此工作分支' }).click();
  const chooser = page.getByRole('dialog', { name: '切换工作分支' });
  await expect(chooser.getByRole('radio', { name: /使用该分支已有会话/ })).toBeDisabled();
  await capture(page, 'branch-switch');
  await chooser.getByRole('button', { name: '确认切换' }).click();
  await expect(page).toHaveURL(/\/chat\//);
  await expect(page.getByText(hint, { exact: true })).toBeVisible();
  await capture(page, 'clean-chat');
  expect((await (await page.request.get(base)).json()).write_branch_id).toBe(fork.id);

  const first = await (await page.request.get(base)).json();
  const previous = first.home_conversation_id;
  const second = await page.request.post(base + '/conversation/bind', {
    data: { operation_id: 'exec23-supersede', expected_control_version: first.control_version, mode: 'new' },
  });
  expect(second.ok()).toBeTruthy();
  await page.goto(`/chat/${previous}`);
  await expect(page.getByText('分支历史研发会话', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '发送给研发助手的消息' })).toBeDisabled();
  await expect(page.getByRole('link', { name: '前往当前活跃会话' })).toBeVisible();
  await capture(page, 'history-chat');
  await page.getByRole('button', { name: '重新设为本分支活跃会话' }).click();
  const textbox = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await expect(textbox).toBeEnabled();
  await textbox.fill('从交接继续核对样本。');
  await textbox.press('Enter');
  await expect(page.locator('[data-message-id]').getByText('从交接继续核对样本。', { exact: true })).toBeVisible();
  await expect(page.getByText(hint, { exact: true })).toHaveCount(0);
});

test('EXEC-23 材料分类、地图排除记录、跨分支克隆和只读导出', async ({ page }) => {
  test.setTimeout(60_000);
  const doc = await (await page.request.post('/api/sources/text', {
    data: { title: '离线排序样本', content: '主线路径 A：统一样本基线。' },
  })).json();
  const chat = await (await page.request.post('/api/conversations', { data: { title: '排序方案研发' } })).json();
  const task = await (await page.request.post(`/api/conversations/${chat.id}/research-task`, {
    data: { operation_id: 'exec23-map', goal: '保持处理延时可比较', auto_run: false, source_ids: [doc.id] },
  })).json();
  const base = `/api/research-tasks/${task.id}`;
  const main = `${base}/branches/${task.main_branch_id}`;
  const updated = await page.request.post(`/api/__offline/exec18/research/${task.id}/legacy-brief`, {
    data: { brief: { dead_ends: '排除未固定负载下的延时对比。' }, branch_id: task.main_branch_id },
  });
  expect(updated.status()).toBe(201);
  await page.goto(`/research/${task.id}`);
  await page.getByRole('button', { name: /范围、约束与验收口径/ }).click();
  await expect(page.getByText('排除未固定负载下的延时对比。')).toBeVisible();
  const materials = page.getByRole('region', { name: '固定锚定资料与分类整理' });
  await expect(materials.getByRole('group', { name: '按材料分类筛选' }).getByRole('button')).toHaveCount(5);
  await expect(materials.getByRole('link', { name: '离线排序样本' })).toHaveAttribute('href', `/sources/${doc.id}?version=${doc.version_id}`);
  await materials.getByRole('button', { name: '分类/备注' }).click();
  const classification = page.getByRole('dialog', { name: '编辑材料分类与备注' });
  await expect(classification).toContainText('仅对当前研发任务生效，不修改全局材料库原件。');
  await chooseSelect(classification.getByRole('combobox', { name: '材料分类' }), 'experiment');
  await classification.getByRole('textbox', { name: '研发备注' }).fill('准备复核长尾延迟。');
  await capture(page, 'material-edit');
  const latest = await (await page.request.get(base)).json();
  const concurrent = await page.request.post(base + '/docs', { data: {
    operation_id: 'concurrent-handoff', expected_control_version: latest.control_version,
    expected_revision_id: latest.head.id, handoff_md: '同时更新了交接文档。',
  } });
  expect(concurrent.status()).toBe(200);
  await classification.getByRole('button', { name: '保存分类与备注' }).click();
  await classification.getByRole('button', { name: '刷新分支' }).click();
  await expect(classification.getByRole('textbox', { name: '研发备注' })).toHaveValue('准备复核长尾延迟。');
  await classification.getByRole('button', { name: '保存分类与备注' }).click();
  await materials.getByRole('button', { name: /^实验数据/ }).click();
  await expect(materials.getByText('准备复核长尾延迟。')).toBeVisible();
  await materials.getByRole('button', { name: /^原始资料/ }).click();
  await expect(materials.getByText('此分类暂无固定资料。')).toBeVisible();

  await page.getByRole('tab', { name: /^研究地图/ }).click();
  await page.getByRole('button', { name: '新增主题' }).click();
  const editor = page.getByRole('dialog', { name: '新增研究主题' });
  await editor.getByLabel('具体问题').fill('怎样复核排序长尾延时？');
  await editor.getByLabel(/已排除方向/).fill('排除未隔离缓存的方案。');
  await editor.getByRole('button', { name: '保存主题' }).click();
  await expect(page.getByText('排除未隔离缓存的方案。', { exact: true })).toBeVisible();
  await chooseSelect(page.getByRole('combobox', { name: '快捷修改主题状态' }), 'investigating');
  await expect.poll(async () => (await (await page.request.get(base + '/map')).json()).nodes[0]).toMatchObject({
    status: 'investigating', criteria: '', ruled_out: '排除未隔离缓存的方案。',
  });
  await capture(page, 'map-tree');
  await page.getByRole('button', { name: '导图视图' }).click();
  await expect(page.getByRole('button', { name: '导图视图' })).toHaveAttribute('aria-pressed', 'true');
  await capture(page, 'map-graph');

  const preview = await (await page.request.get(main + '/commit-preview')).json();
  const committed = await page.request.post(main + '/commits', {
    data: { operation_id: 'exec23-comparison', message: '固定长尾延时研究', preview_hash: preview.preview_hash },
  });
  expect(committed.status()).toBe(201);
  const fixed = await committed.json();
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
  await page.getByRole('button', { name: '快照详情', exact: true }).click();
  const snapshotDownload = page.waitForEvent('download');
  await page.getByRole('link', { name: '导出此快照 (.zip)' }).click();
  expect((await snapshotDownload).suggestedFilename()).toBe('main.zip');
  await page.getByRole('button', { name: '从此快照分叉' }).click();
  const fork = page.getByRole('dialog', { name: '从提交创建分支' });
  await fork.getByLabel('研发分支名称').fill('长尾对照');
  await expect(fork.getByRole('radio', { name: '新开干净会话' })).toBeChecked();
  await fork.getByRole('radio', { name: '分叉并继承当前会话历史' }).check();
  await capture(page, 'fork-transcript');
  await fork.getByRole('button', { name: '创建分支', exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[^/]+$/);
  await expect(page).not.toHaveURL(new RegExp(`/chat/${chat.id}$`));
  await expect(page.locator('[data-message-id]').getByText('保持处理延时可比较', { exact: true })).toBeVisible();
  const fresh = await (await page.request.get(base)).json();
  expect(fresh.write_branch_name).toBe('长尾对照');
  await page.goto(`/research/${task.id}?tab=commits&branch=${task.main_branch_id}`);
  await page.getByRole('button', { name: '全分支 A/B 对比' }).click();
  await expect(page.getByRole('combobox', { name: '左侧分支' })).toHaveAttribute('data-value', task.main_branch_id);
  await expect(page.getByRole('combobox', { name: '右侧分支' })).toHaveAttribute('data-value', fresh.write_branch_id);
  await expect(page.getByRole('combobox', { name: '左侧版本' })).toHaveAttribute('data-value', fixed.id);
  await page.getByRole('button', { name: '互换', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '右侧版本' })).toHaveAttribute('data-value', fixed.id);
  await capture(page, 'compare');
  await page.getByRole('button', { name: '快照详情', exact: true }).click();
  await page.getByRole('button', { name: '从此快照采纳节点' }).click();
  const adoption = page.getByRole('dialog', { name: '采纳固定提交的节点' });
  await adoption.getByRole('radio', { name: '保留为独立新节点' }).check();
  await adoption.getByRole('button', { name: '生成采纳预览' }).click();
  await expect(adoption.getByText('排除未隔离缓存的方案。', { exact: true }).last()).toBeVisible();
  await adoption.getByLabel('采纳理由').fill('保留这个尚无结论的探索方向。');
  await capture(page, 'adoption');
  await adoption.getByRole('button', { name: '确认采纳' }).click();
  await expect(adoption).toHaveCount(0);
  const targetMap = await (await page.request.get(base + '/map')).json();
  expect(targetMap.nodes).toHaveLength(2);
  expect(targetMap.nodes.map((node: { ruled_out: string }) => node.ruled_out)).toEqual([
    '排除未隔离缓存的方案。', '排除未隔离缓存的方案。',
  ]);
  const branch = await (await page.request.get(base + '/branches')).json();
  const currentMain = branch.items.find((item: { id: string }) => item.id === task.main_branch_id);
  const archive = await page.request.post(main + '/archive', {
    data: { operation_id: 'exec23-archive', expected_revision_id: currentMain.head.id },
  });
  expect(archive.status()).toBe(200);
  await page.reload();
  const selector = page.getByRole('combobox', { name: '选择查看分支' });
  await selector.click();
  await expect(page.getByRole('group', { name: '已归档分支 · 只读' })).toContainText('main');
  await page.keyboard.press('Escape');
  const archiveDownload = page.waitForEvent('download');
  await page.getByRole('link', { name: '导出 main 工作区 (.zip)' }).click();
  expect((await archiveDownload).suggestedFilename()).toBe('main.zip');
});
