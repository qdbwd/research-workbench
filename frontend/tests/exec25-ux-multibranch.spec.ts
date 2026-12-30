import { expect, test, type Page } from '@playwright/test';

const screenshots =
  process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ??
  '../artifacts/verification/exec25/screenshots';

async function capture(page: Page, scene: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      )
      .toBeLessThanOrEqual(1);
    await page.screenshot({
      path: `${screenshots}/exec25-${scene}-${width}.png`,
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('EXEC-25 聊天多分支并存、输入框自适应与工作台 5-Tab 分支联动', async ({ page }) => {
  test.setTimeout(90_000);
  const project = await (
    await page.request.post('/api/conversation-projects', {
      data: { name: '支付网关改造', request_key: 'exec25-e2e-proj' },
    })
  ).json();
  const chat = await (
    await page.request.post('/api/conversations', {
      data: { title: '主线压测排查', project_id: project.id },
    })
  ).json();
  const task = await (
    await page.request.post(`/api/conversations/${chat.id}/research-task`, {
      data: {
        operation_id: 'exec25-e2e-start',
        goal: '排查 3500 QPS 支付网关雪崩并形成 15 天改造方案',
        auto_run: false,
      },
    })
  ).json();
  const base = `/api/research-tasks/${task.id}`;
  const main = `${base}/branches/${task.main_branch_id}`;

  // 添加一条地图节点并提交基线
  const nodeRes = await page.request.post(`${base}/map`, {
    data: {
      operation_id: 'exec25-e2e-node',
      expected_control_version: task.control_version,
      expected_revision_id: task.head.id,
      operation: {
        action: 'save',
        node: {
          question: '核对 3500 QPS 连接池缺口',
          status: 'investigating',
          criteria: 'Little Law 核算',
          conclusion: '需求 630 连接，现有 250，缺口 380',
          ruled_out: '排除仅靠调流量配比解决雪崩',
        },
      },
    },
  });
  expect(nodeRes.ok()).toBeTruthy();
  const preview = await (await page.request.get(`${main}/commit-preview`)).json();
  const commit = await (
    await page.request.post(`${main}/commits`, {
      data: {
        operation_id: 'exec25-e2e-commit',
        message: '固定连接池缺口核算基线',
        preview_hash: preview.preview_hash,
      },
    })
  ).json();
  const fork = await (
    await page.request.post(`${base}/branches`, {
      data: {
        operation_id: 'exec25-e2e-fork',
        source_commit_id: commit.id,
        name: 'RFC-B 评估',
      },
    })
  ).json();

  // 为分叉分支绑定干净会话（不阻塞 main 会话）
  const latest = await (await page.request.get(base)).json();
  const bindRes = await page.request.post(`${base}/conversation/bind`, {
    data: {
      operation_id: 'exec25-e2e-bind-alt',
      expected_control_version: latest.control_version,
      branch_id: fork.id,
      mode: 'new',
    },
  });
  expect(bindRes.ok()).toBeTruthy();

  // 1. 聊天页：验证输入框自适应撑高 + 右侧研发工作台 + 侧栏可见新干净会话
  await page.goto(`/chat/${chat.id}`);
  const composer = page.getByRole('textbox', { name: '发送给研发助手的消息' });
  await expect(composer).toBeEnabled();
  const initialHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  await composer.fill(
    Array.from({ length: 10 }, (_, i) => `${i + 1}. 核对第 ${i + 1} 项上线前连接池与熔断检查项。`).join('\n'),
  );
  const grownHeight = await composer.evaluate((el) => el.getBoundingClientRect().height);
  expect(grownHeight).toBeGreaterThan(initialHeight + 40);
  expect(grownHeight).toBeLessThanOrEqual(285);
  await composer.fill('');

  // 打开右侧研发工作台与地图
  await page.getByRole('button', { name: /^在右侧查看研发任务/ }).click();
  await expect(page.getByRole('tab', { name: /^研发工作台/ })).toHaveAttribute('aria-selected', 'true');
  const side = page.frameLocator('iframe[title^="研发工作台"]');
  await side.getByRole('tab', { name: /^研究地图/ }).click();
  await expect(side.getByText('核对 3500 QPS 连接池缺口').first()).toBeVisible();
  await capture(page, 'chat-embedded');

  // 2. 工作台：验证 5-Tab 完整、全局分支下拉联动、分支重命名与 Commit 术语统一
  await page.goto(`/research/${task.id}`);
  for (const tabName of ['简报与方法', '研究地图', '独立实验', '分支与提交', '研发成果']) {
    await expect(page.getByRole('tab', { name: new RegExp('^' + tabName) })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: /自主.*推进/ })).toHaveCount(0);

  const branchBtn = page.getByRole('button', { name: '切换查看分支' });
  await branchBtn.click();
  await page.getByRole('menuitemradio', { name: /main · 主分支/ }).click();
  await expect(page).toHaveURL(new RegExp(`branch=${task.main_branch_id}`));
  await branchBtn.click();
  await expect(page.getByRole('menuitem', { name: /main 保留为主分支名/ })).toBeDisabled();
  await page.getByRole('menuitemradio', { name: /RFC-B 评估/ }).click();
  await expect(page).toHaveURL(new RegExp(`branch=${fork.id}`));
  await expect(branchBtn).toContainText('RFC-B 评估');

  // 重命名非主活跃分支
  await branchBtn.click();
  await page.getByRole('menuitem', { name: /重命名「RFC-B 评估」/ }).click();
  const renameDialog = page.getByRole('dialog', { name: '重命名分支' });
  await renameDialog.getByRole('textbox', { name: /新分支名称/ }).fill('RFC-B 长期演进');
  await renameDialog.getByRole('button', { name: '保存名称' }).click();
  await expect(branchBtn).toContainText('RFC-B 长期演进');
  await capture(page, 'workbench-brief');

  // Tab 2 研究地图
  await page.getByRole('tab', { name: /^研究地图/ }).click();
  await expect(page.getByText('核对 3500 QPS 连接池缺口').first()).toBeVisible();
  await capture(page, 'workbench-map');

  // Tab 4 分支与提交：仅保留 1 枚「提交当前变更」按钮，零「封存快照」
  await page.getByRole('tab', { name: /^分支与提交/ }).click();
  await expect(page.getByRole('button', { name: '提交当前变更' })).toHaveCount(1);
  await expect(page.getByText('封存快照')).toHaveCount(0);
  await capture(page, 'workbench-commits');
});

test('EXEC-25 记忆回收站、复盘清理、焕新自进化设置与学习风格页面', async ({ page }) => {
  test.setTimeout(60_000);
  const activeMem = await (
    await page.request.post('/api/memories', {
      data: { content: '分析性能瓶颈时优先用 Little Law 核算连接池', memory_slot: 'user', scope: 'global', topic: '' },
    })
  ).json();
  const trashMem = await (
    await page.request.post('/api/memories', {
      data: { content: '待放入回收站的旧临时偏好', memory_slot: 'user', scope: 'global', topic: '' },
    })
  ).json();
  const delRes = await page.request.patch(`/api/memories/${trashMem.id}`, {
    data: { expected_revision: trashMem.revision, status: 'deleted' },
  });
  expect(delRes.ok()).toBeTruthy();

  await page.goto('/memories');
  await expect(page.getByRole('tab', { name: /有效记忆（\d+）/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(activeMem.content)).toBeVisible();

  // 切到回收站视图并截图
  await page.getByRole('tab', { name: /回收站（1）/ }).click();
  await expect(page.getByText(/30 天自动从数据库彻底物理清除/)).toBeVisible();
  await expect(page.getByText(trashMem.content)).toBeVisible();
  await expect(page.getByRole('button', { name: '一键清空回收站' })).toBeVisible();
  await capture(page, 'memory-trash');

  // 打开焕新 Toggle 版自进化设置弹窗并截图
  await page.getByRole('button', { name: '自进化设置' }).click();
  const settingsDialog = page.getByRole('dialog', { name: '自进化设置' });
  await expect(settingsDialog.getByRole('switch')).toHaveCount(3);
  await expect(settingsDialog.locator('fieldset')).toHaveCount(0);
  await capture(page, 'evolution-settings');
  await settingsDialog.getByRole('button', { name: '取消' }).click();

  // 彻底删除单条回收站记忆，再新增并移入回收站以实测「一键清空回收站」真链路（验证无 undefined）
  await page.getByRole('button', { name: /彻底删除/ }).click();
  await page.getByRole('dialog', { name: '彻底删除这条记忆？' }).getByRole('button', { name: '确认彻底删除' }).click();
  await expect(page.getByRole('tab', { name: '回收站（0）' })).toBeVisible();

  const bulkMem = await (
    await page.request.post('/api/memories', {
      data: { content: 'EXEC25_待一键清空回收站验证记忆', memory_slot: 'user', scope: 'global', topic: '' },
    })
  ).json();
  const bulkDelRes = await page.request.patch(`/api/memories/${bulkMem.id}`, {
    data: { expected_revision: bulkMem.revision, status: 'deleted' },
  });
  expect(bulkDelRes.ok()).toBeTruthy();
  await page.reload();
  await page.getByRole('tab', { name: /回收站（1）/ }).click();
  await page.getByRole('button', { name: '一键清空回收站' }).click();
  const emptyDialog = page.getByRole('dialog', { name: '清空记忆回收站？' });
  await expect(emptyDialog.getByText(/本次预计彻底删除 1 条/)).toBeVisible();
  await emptyDialog.getByRole('button', { name: '确认彻底清空' }).click();
  const emptyNotice = page.getByText('已清空回收站，彻底删除 1 条记忆。');
  await expect(emptyNotice).toBeVisible();
  await expect(page.getByRole('tab', { name: '回收站（0）' })).toBeVisible();

  // 复盘中心右侧含清理按钮
  await page.getByRole('button', { name: /复盘中心/ }).click();
  await expect(page.getByRole('button', { name: '清理已驳回 / 无效记录' })).toBeVisible();

  // 学习风格与偏好 + 新版 FeatureGuide + 更多操作菜单
  await page.goto('/learning-profiles');
  await expect(page.getByRole('tab', { name: '风格与偏好', selected: true })).toBeVisible();
  const guideBtn = page.getByRole('button', { name: '使用说明' });
  await expect(guideBtn).toHaveAttribute('aria-expanded', 'false');
  await guideBtn.click();
  await expect(guideBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('这是干嘛的？')).toHaveCount(0);
  await expect(page.getByText('与研发工作台的区别')).toHaveCount(0);
  await page.getByRole('button', { name: '更多操作' }).click();
  await expect(page.getByRole('menu', { name: '学习风格更多操作' })).toBeVisible();
  await capture(page, 'learning-profiles');
});
