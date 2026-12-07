import { chooseSelect } from './choose-select';
import { expect, test, type Page } from '@playwright/test';

const screenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/exec12/screenshots';
const adoptionScreenshots = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification';

async function openVersionsFromChat(page: Page) {
  await page.getByRole('button', { name: '更多研发操作' }).click();
  await page.getByRole('menuitem', { name: '打开完整工作台' }).click();
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
}

async function viewBranch(page: Page, name: RegExp) {
  const branch = page.getByRole('group', { name: '查看分支' }).getByRole('button', { name });
  await branch.click();
  await expect(branch).toHaveAttribute('aria-pressed', 'true');
}

test('reviews a fixed trial commit and forks it without moving the conversation', async ({ page }) => {
  const chat = await (await page.request.post('/api/conversations', {
    data: { trial_case: 'operations-pilot-v1' },
  })).json();
  const started = await page.request.post(`/api/conversations/${chat.id}/research-task`, {
    data: { auto_run: false, operation_id: 'compare-trial', goal: '核对运维问答助手的内部试点材料' },
  });
  expect(started.status()).toBe(201);
  const task = await started.json();
  const mapPath = `/api/research-tasks/${task.id}/map`;
  const added = await page.request.post(mapPath, { data: {
    operation_id: 'commit-trial-node',
    expected_revision_id: task.head.id,
    expected_control_version: task.control_version,
    reason: '建立试点的证据检查项',
    operation: { action: 'save', node: {
      question: '先核对哪个版本的手册？',
      criteria: '对照现行手册的适用时间',
      conclusion: '以现行值班操作手册为依据。',
    } },
  } });
  expect(added.ok()).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/chat/${chat.id}`);
  const composer = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await composer.fill('稍后核对故障复盘');
  await openVersionsFromChat(page);
  await expect(page.getByText('此分支还没有正式提交。')).toBeVisible();
  await page.getByRole('button', { name: '封存快照', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '封存全量研发快照' });
  await expect(preview.getByText('值班操作手册', { exact: true })).toBeVisible();
  await preview.getByRole('textbox', { name: '快照说明' }).fill('固定试点基线');
  const current = await (await page.request.get(`/api/research-tasks/${task.id}`)).json();
  const map = await (await page.request.get(mapPath)).json();
  const changed = await page.request.post(mapPath, { data: {
    operation_id: 'commit-trial-child',
    expected_revision_id: current.head.id,
    expected_control_version: current.control_version,
    reason: '预览期间新增适用范围的检查',
    operation: { action: 'save', node: {
      parent_id: map.nodes[0].id, question: '跨班组交接是否适用？', criteria: '检查复盘涉及的班组',
    } },
  } });
  expect(changed.ok()).toBeTruthy();
  await preview.getByRole('button', { name: '确认封存快照' }).click();
  await expect(preview.getByRole('button', { name: '确认封存快照' })).toBeDisabled();
  await preview.getByRole('button', { name: '重新预览' }).click();
  await expect(preview.getByRole('textbox', { name: '快照说明' })).toHaveValue('固定试点基线');
  await expect(preview.getByRole('button', { name: '跨班组交接是否适用？' })).toBeVisible();
  await preview.getByRole('button', { name: '确认封存快照' }).click();

  await expect(page.getByRole('heading', { name: '固定试点基线', exact: true })).toBeVisible();
  await expect(page.getByText(/快照详情 · 只读/)).toBeVisible();
  await expect(page.getByRole('link', { name: '值班操作手册', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '先核对哪个版本的手册？', exact: true }).press('Enter');
  const conclusions = page.getByText('以现行值班操作手册为依据。', { exact: true });
  await expect(conclusions).toHaveCount(2);
  await expect(conclusions.last()).toBeVisible();
  await page.screenshot({ path: `${screenshots}/snapshot-1440.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${screenshots}/snapshot-390.png`, fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '从此快照分叉' }).click();
  const fork = page.getByRole('dialog', { name: '从提交创建分支' });
  await fork.getByRole('textbox', { name: '研发分支名称' }).fill('分支：复核检索排序');
  await fork.getByRole('button', { name: '创建分支', exact: true }).click();
  await expect(page.getByRole('group', { name: '查看分支' }).getByRole('button', { name: /^分支：复核检索排序/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/会话当前写入：main/)).toBeVisible();
  const branches = await (await page.request.get(`/api/research-tasks/${task.id}/branches`)).json();
  expect(branches.items).toHaveLength(2);
  await page.getByRole('button', { name: '封存快照', exact: true }).click();
  await preview.getByRole('textbox', { name: '快照说明' }).fill('继承试点基线');
  await preview.getByRole('button', { name: '确认封存快照' }).click();
  await expect(page.getByRole('heading', { name: '继承试点基线' })).toBeVisible();
  await page.getByRole('button', { name: '全分支 A/B 对比' }).click();
  await expect(page.getByText(/共同起点/)).toContainText('#' + branches.items[0].commits[0].short_hash);
  await expect(page.getByText('没有差异。')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => {
    if (document.documentElement.scrollWidth <= innerWidth) return [];
    return [...document.querySelectorAll<HTMLElement>('main, main *')].filter((node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.right > innerWidth + 1;
    }).slice(0, 8).map((node) => ({
      tag: node.tagName, cls: node.className, text: node.textContent?.slice(0, 45), right: node.getBoundingClientRect().right,
    }));
  })).toEqual([]);
  await page.screenshot({ path: `${screenshots}/split-clean-390.png`, fullPage: true });
  await page.getByRole('button', { name: /^已关联会话/ }).click();
  await page.getByRole('menuitem', { name: '打开当前对话' }).click();
  await expect(composer).toHaveValue('稍后核对故障复盘');
  await page.getByRole('button', { name: /切换写入分支.*main/ }).click();
  await page.getByRole('menuitemradio', { name: /分支：复核检索排序/ }).click();
  await expect(page.getByRole('button', { name: /切换写入分支.*分支：复核检索排序/ })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/chat/${chat.id}$`));
  await page.goto(`/research/${task.id}`);
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
  await expect(page.getByRole('group', { name: '查看分支' }).getByRole('button', { name: /^分支：复核检索排序/ })).toHaveAttribute('aria-pressed', 'true');
  await viewBranch(page, /^main/);
  await page.getByRole('button', { name: /固定试点基线/ }).click();
  await expect(page.getByRole('heading', { name: '固定试点基线', exact: true })).toBeVisible();
});

test('a cancelled trial can start a new round and archive the original branch', async ({ page }) => {
  const chat = await (await page.request.post('/api/conversations', {
    data: { trial_case: 'operations-pilot-v1' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${chat.id}/research-task`, {
    data: { auto_run: false, operation_id: 'begin', goal: '评估运维问答助手能否进入试点' },
  })).json();
  const base = `/api/research-tasks/${task.id}`;
  const main = `${base}/branches/${task.main_branch_id}`;
  const preview = await (await page.request.get(main + '/commit-preview')).json();
  const fixed = await page.request.post(main + '/commits', {
    data: { operation_id: 'fixed', preview_hash: preview.preview_hash, message: '冻结试点资料' },
  });
  expect(fixed.status()).toBe(201);
  await page.goto(`/chat/${chat.id}`);
  const composer = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await composer.fill('重新核对交接范围。');
  await page.getByRole('button', { name: '更多研发操作' }).click();
  await page.getByRole('menuitem', { name: '取消任务', exact: true }).click();
  await page.getByRole('button', { name: '确认取消任务', exact: true }).click();
  await expect(page.getByRole('region', { name: '当前研发任务' })).toContainText('已取消');
  await openVersionsFromChat(page);
  await page.getByRole('button', { name: /冻结试点资料/ }).click();
  await page.getByRole('button', { name: '从此快照分叉' }).click();
  const fork = page.getByRole('dialog', { name: '从提交创建分支' });
  await fork.getByRole('textbox', { name: '研发分支名称' }).fill('复核适用范围');
  await fork.getByRole('button', { name: '创建分支', exact: true }).click();
  await page.getByRole('button', { name: '在此分支开始新一轮' }).click();
  await page.getByRole('dialog', { name: '从固定提交开始新一轮' }).getByRole('button', { name: '确认开始新一轮' }).click();
  await expect(page.getByRole('group', { name: '查看分支' }).getByRole('button', { name: /复核适用范围.*写入中/ })).toBeVisible();
  await viewBranch(page, /^main/);
  await page.getByRole('button', { name: '归档此分支' }).click();
  await page.getByRole('dialog', { name: '归档研发分支' }).getByRole('button', { name: '确认归档' }).click();
  await expect(page.getByRole('group', { name: '查看分支' }).getByRole('button', { name: /^main.*已归档/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '封存快照', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: /冻结试点资料/ }).click();
  await expect(page.getByRole('link', { name: '值班操作手册', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^已关联会话/ }).click();
  await page.getByRole('menuitem', { name: '打开当前对话' }).click();
  await expect(composer).toHaveValue('重新核对交接范围。');
});

test('adopts one node from a fixed comparison into another branch', async ({ page }) => {
  const chat = await (await page.request.post('/api/conversations', {
    data: { trial_case: 'operations-pilot-v1' },
  })).json();
  const task = await (await page.request.post(`/api/conversations/${chat.id}/research-task`, {
    data: { auto_run: false, operation_id: 'begin', goal: '评估内部试点的检索失败' },
  })).json();
  const base = `/api/research-tasks/${task.id}`;
  const main = `${base}/branches/${task.main_branch_id}`;
  async function commit(path: string, message: string) {
    const preview = await (await page.request.get(path + '/commit-preview')).json();
    const saved = await page.request.post(path + '/commits', {
      data: { operation_id: message, preview_hash: preview.preview_hash, message },
    });
    expect(saved.status()).toBe(201);
    return saved.json();
  }
  const initial = await commit(main, '固定问题范围');
  const target = await (await page.request.post(base + '/branches', {
    data: { operation_id: 'fork', name: '对照路线', source_commit_id: initial.id },
  })).json();
  const targetPath = `${base}/branches/${target.id}`;
  await commit(targetPath, '固定对照范围');
  const saved = await page.request.post(base + '/map', { data: {
    operation_id: 'record-finding', expected_control_version: task.control_version,
    expected_revision_id: task.head.id, reason: '记录当前路线的排查结论',
    operation: { action: 'save', node: {
      question: '现行手册从哪里丢失？', criteria: '核对最终上下文',
      conclusion: '手册在组装上下文时被截断。',
    } },
  } });
  expect(saved.status()).toBe(200);
  await commit(main, '固定截断结论');
  await page.goto(`/chat/${chat.id}`);
  await openVersionsFromChat(page);
  await page.getByRole('button', { name: '全分支 A/B 对比' }).click();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await expect(page.getByText('手册在组装上下文时被截断。', { exact: true })).toBeVisible();
    await page.screenshot({ path: `${screenshots}/split-diff-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '← 采纳左侧', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '采纳固定提交的节点' });
  await chooseSelect(dialog.getByLabel('目标分支'), { label: '对照路线' });
  await chooseSelect(dialog.getByLabel('目标上级主题'), { label: '作为顶层主题' });
  await dialog.getByRole('button', { name: '生成采纳预览' }).click();
  await expect(dialog.getByText('手册在组装上下文时被截断。', { exact: true })).toBeVisible();
  await expect(dialog.getByText('目标地图尚无此节点。')).toBeVisible();
  await dialog.getByLabel('采纳理由').fill('保留这条排查线继续验证');
  const bumped = await page.request.post(`/api/__offline/exec18/research/${task.id}/legacy-brief`, { data: {
    branch_id: target.id, brief: { next_action: '先核对交接范围' },
  } });
  expect(bumped.status()).toBe(201);
  await dialog.getByRole('button', { name: '确认采纳', exact: true }).click();
  await dialog.getByRole('button', { name: '刷新目标进展', exact: true }).click();
  await dialog.getByRole('button', { name: '生成采纳预览' }).click();
  await expect(dialog.getByLabel('采纳理由')).toHaveValue('保留这条排查线继续验证');
  await page.screenshot({ path: `${adoptionScreenshots}/research-cross-adoption-desktop.png` });
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = (await dialog.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${adoptionScreenshots}/research-cross-adoption-narrow.png` });
  await page.setViewportSize(desktop);
  await dialog.getByRole('button', { name: '确认采纳', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('已写入「对照路线」的当前进展。')).toBeVisible();
  await viewBranch(page, /^对照路线/);
  await expect(page.getByText(/会话当前写入：main/)).toBeVisible();
  await expect(page.getByRole('heading', { name: /当前工作区相对.*未提交变更/ })).toBeVisible();
  await expect(page.getByRole('region', { name: /研究地图议题/ }).getByText('待复核', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '丢弃未提交改动' }).click();
  const restore = page.getByRole('dialog', { name: '丢弃未提交改动' });
  await expect(restore).toContainText('追加一条修订');
  await restore.getByRole('button', { name: '确认丢弃' }).click();
  await expect(page.getByText('工作区已恢复。')).toBeVisible();
  await expect(page.getByText('✓ 工作区干净', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /固定对照范围/ })).toBeVisible();
});
