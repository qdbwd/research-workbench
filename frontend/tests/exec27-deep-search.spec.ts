import { execFileSync } from 'node:child_process';
import { test, expect, type Page } from '@playwright/test';

const dir =
  process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';
const settings = '/api/web-search/settings';
const retain = '/api/web-snapshots/retain';
const viewport = (page: Page, width: number) =>
  page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
async function shot(page: Page, name: string, width: number) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(1);
  await expect(page.locator('body')).not.toContainText('undefined');
  await page.screenshot({
    path: dir + '/exec27-' + name + '-' + width + '.png',
    animations: 'disabled',
  });
}
async function post(page: Page, path: string, data: object) {
  const res = await page.request.post(path, { data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}
// 仅在 Playwright 创建的唯一随机 schema 上，给本用例通过真实 API 发出的任务注入离线结果。
function seed(id: string, mode: string) {
  execFileSync(
    '/workspace/.venv/bin/python',
    [
      '-c',
      String.raw`
from types import SimpleNamespace
import os,sys,re
from sqlalchemy import create_engine,text
from sqlalchemy.orm import sessionmaker
from knowledgeops_agent.app.runs.service import RunService
from knowledgeops_agent.app.runs.questions import RunQuestions
from knowledgeops_agent.sources.deep_search import update_deep_search_state
from knowledgeops_agent.sources.snapshots import WebSnapshotService
from knowledgeops_agent.persistence.models import WebSearchSnapshot
engine=create_engine(os.environ["TEST_DATABASE_URL"])
if engine.url.database!="knowledgeops_test": raise RuntimeError("wrong test database")
with engine.connect() as conn:
    schema,=conn.scalars(text("select nspname from pg_namespace where nspname ~ '^browser_[a-f0-9]{32}$'"))
if not re.fullmatch(r"browser_[0-9a-f]{32}", schema): raise RuntimeError("unexpected schema")
db=create_engine(engine.url,connect_args={"options":f"-csearch_path={schema}"})
sessions=sessionmaker(db,expire_on_commit=False)
jobs=RunService(sessions)
rid,mode=sys.argv[1:]
run=jobs.get_run(rid)
worker="exec27"
assert jobs.claim(worker,run_id=rid,generation=run["generation"])
if mode=="plan":
    ctx=SimpleNamespace(jobs=jobs,worker_id=worker,run_id=rid,root_id=rid)
    with sessions.begin() as session:
        update_deep_search_state(session,rid,state="waiting_confirmation",plan_id=rid)
    questions=RunQuestions(jobs)
    questions.ensure(ctx,"plan",dict(question="是否按上方检索计划开始深度搜索？",context="核查官方版本说明，交叉验证升级路径与兼容性。",plan_id=rid,dimensions=["版本说明","兼容性"],focus="docs",max_read_pages=12,ttl_hours=24),kind="search_plan")
    questions.settle_wait(ctx,{})
else:
    snapshots=WebSnapshotService(sessions)
    ids=[]
    for i in range(20):
        title=["数据库升级指南","版本兼容性报告","旧版发行说明"][i] if i<3 else f"升级案例 {i}"
        item=snapshots.save_snapshot(conversation_id=run["conversation_id"],root_run_id=rid,run_id=rid,url=f"https://example.org/{rid}/{i}",title=title,content_text=("升级前先验证扩展兼容性和备份恢复流程。\n"*340 if i==0 else "逐项验证查询计划和统计信息，记录升级前后的性能差异。"),authority_tier=["primary","secondary","community"][min(i,2)],content_kind=["html","pdf","browser"][min(i,2)])
        ids.append(item["id"])
    with sessions.begin() as session:
        old=session.get(WebSearchSnapshot,ids[2])
        old.status="expired"
        old.expired_at=jobs.now()
        old.content_text=""
    jobs.finish(rid,worker,outcome={"answer":f"先核对[升级指南](/api/web-snapshots/{ids[0]})，再对照[旧版说明](/api/web-snapshots/{ids[2]})。"})
`,
      id,
      mode,
    ],
    { cwd: '/workspace', timeout: 30000 },
  );
}

test('EXEC27 settings persist, handle stale revisions and keep tabs stationary', async ({
  page,
}) => {
  test.setTimeout(60000);
  for (const width of [1440, 390]) {
    await viewport(page, width);
    await page.goto('/retrieval?tab=web-search');
    const pages = page.getByLabel('最多精读页', { exact: true });
    await expect(pages).toBeVisible();
    await shot(page, 'settings', width);
    await page.getByRole('button', { name: /在线与深度搜索使用说明/ }).click();
    await expect(page.getByText('开箱零付费运行', { exact: true })).toBeVisible();
    const advanced = page.getByRole('button', { name: /高级检索/ });
    await advanced.click();
    await expect(page.getByLabel('单次条数', { exact: true })).toBeVisible();
    await page.getByText('开箱零付费运行', { exact: true }).scrollIntoViewIfNeeded();
    await shot(page, 'guide', width);
    await page.getByLabel('反思轮数', { exact: true }).scrollIntoViewIfNeeded();
    await shot(page, 'advanced', width);
    const count = width === 390 ? '14' : '13';
    await pages.fill(count);
    const save = page.getByRole('button', { name: '保存配置' });
    await save.click();
    await expect(page.getByText(/已保存在线与深度搜索设置/)).toBeVisible();
    await page.reload();
    await expect(pages).toHaveValue(count);
    const live = await (await page.request.get(settings)).json();
    expect(
      (
        await page.request.patch(settings, {
          data: { expected_revision: live.revision, max_read_pages: 12 },
        })
      ).ok(),
    ).toBeTruthy();
    await pages.fill('16');
    const conflict = page.waitForResponse((r) => r.url().endsWith(settings) && r.status() === 409);
    await save.click();
    await conflict;
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: '刷新最新配置' }).click();
    await expect(pages).toHaveValue('12');
    const tab = page.getByRole('tab', { name: '向量知识库与文档索引' });
    await page.getByRole('heading', { name: '智能体设置' }).scrollIntoViewIfNeeded();
    const y = (await tab.boundingBox())!.y;
    await tab.click();
    await expect(page.getByRole('region', { name: '向量索引概览' })).toBeVisible();
    expect(Math.abs((await tab.boundingBox())!.y - y)).toBeLessThan(2);
    await shot(page, 'retrieval', width);
  }
});
test('EXEC27 composer preserves menu, resets one-shot search and keeps focus', async ({ page }) => {
  for (const width of [1440, 390]) {
    await viewport(page, width);
    const chat = await post(page, '/api/conversations', { title: '数据库升级调研' });
    await page.goto('/chat/' + chat.id);
    const menu = page.getByRole('button', { name: '更多设置与材料' });
    await menu.click();
    for (const name of [
      '关联材料',
      '知识与学习',
      '研发模式',
      '本次任务设置',
      '深度搜索（单轮生效）',
    ])
      await expect(page.getByRole('menuitem', { name })).toBeVisible();
    await shot(page, 'menu', width);
    const toggle = page.getByRole('menuitem', { name: /深度搜索/ });
    await toggle.click();
    const chip = page.getByRole('button', { name: /深度搜索 ·/ });
    await chip.click();
    await shot(page, 'focus', width);
    await page.getByRole('menuitemradio', { name: /学术论文/ }).click();
    const message = page.locator('#message');
    await message.fill('查找数据库升级论文');
    const sent = page.waitForResponse(
      (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
    );
    await message.press('Enter');
    const response = await sent;
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON()).toMatchObject({
      deep_search: true,
      search_focus: 'academic',
    });
    await expect(chip).toHaveCount(0);
    await page.reload();
    await menu.click();
    await toggle.click();
    await expect(chip).toContainText('学术论文');
    await page.request.post('/api/runs/' + (await response.json()).id + '/cancel');
  }
});
test('EXEC27 real search plan actions', async ({ page }) => {
  test.setTimeout(90000);
  for (const action of ['approve', 'fallback_light', 'steer', 'cancel']) {
    const width = action === 'approve' || action === 'steer' ? 1440 : 390;
    await viewport(page, width);
    const chat = await post(page, '/api/conversations', { title: '核查升级路径' });
    const run = await post(page, '/api/conversations/' + chat.id + '/messages', {
      content: '核查数据库升级路径',
      deep_search: true,
      search_focus: 'docs',
      request_key: crypto.randomUUID(),
    });
    seed(run.id, 'plan');
    await page.goto('/chat/' + chat.id);
    await expect(page.getByText(/最多精读 12 页/)).toBeVisible();
    if (action === 'fallback_light') await page.getByText(/改为普通轻搜索/).click();
    if (action === 'steer') await page.getByLabel('自定义微调要求').fill('只查官方文档');
    await shot(page, 'plan-' + action, width);
    const answer = action === 'approve' || action === 'fallback_light';
    const result = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' && r.url().endsWith('/' + (answer ? 'answer' : action)),
    );
    await page.getByText(action === 'cancel' ? '取消深搜' : '提交确认', { exact: true }).click();
    const res = await result;
    expect(res.ok(), await res.text()).toBeTruthy();
    if (answer)
      expect(res.request().postDataJSON()).toMatchObject({ kind: 'option', value: action });
    await expect(page.getByLabel('待确认问题')).toHaveCount(0);
    if (action !== 'cancel') await page.request.post('/api/runs/' + run.id + '/cancel');
  }
});

for (const branch of [false, true])
  test(
    'EXEC27 real snapshots and retention ' + (branch ? 'with branch conflict' : 'in ordinary chat'),
    async ({ page }) => {
      test.setTimeout(90000);
      const chat = await post(page, '/api/conversations', { title: '数据库升级调研' });
      const path = '/api/conversations/' + chat.id;
      const task = branch
        ? await post(page, path + '/research-task', {
            goal: '数据库升级影响调研',
            operation_id: crypto.randomUUID(),
            auto_run: false,
          })
        : null;
      const run = await post(page, path + '/messages', {
        content: '收集升级参考资料',
        request_key: crypto.randomUUID(),
      });
      seed(run.id, 'snapshot');
      if (branch)
        await post(page, path + '/messages', {
          content: '继续查证',
          request_key: crypto.randomUUID(),
        });
      const group = await post(page, '/api/retrieval/collections', {
        name: branch ? '分支调研资料' : '数据库与架构专题',
        description: '',
      });
      const before = (await (await page.request.get('/api/sources')).json()).length;
      await viewport(page, 1440);
      await page.goto('/chat/' + chat.id);
      const card = page.getByRole('region', { name: '本次产出与变更' }).first();
      if (branch) await expect(page.getByRole('button', { name: /^在右侧查看研发任务/ })).toBeVisible();
      const list = page.waitForResponse((r) =>
        r.url().endsWith('/runs/' + run.id + '/web-snapshots'),
      );
      await card.getByRole('button', { name: '展开', exact: true }).click();
      const snapshots = (await (await list).json()).items;
      expect(snapshots).toHaveLength(20);
      const show = card.getByText('精选保留到材料库…');
      await expect(show).toBeEnabled();
      for (const width of [1440, 390]) {
        await viewport(page, width);
        await show.scrollIntoViewIfNeeded();
        await shot(page, branch ? 'branch' : 'outputs', width);
      }
      const viewer = page.getByRole('region', { name: '资料查看器' });
      if (!branch) {
        await page.getByRole('link', { name: '升级指南', exact: true }).click();
        await expect(viewer.getByText(/加载更多/)).toBeVisible();
        for (const width of [390, 1440]) {
          await viewport(page, width);
          await shot(page, 'preview', width);
        }
        await viewer.getByText(/加载更多/).click();
        await expect(viewer.getByText('已显示全部正文')).toBeVisible();
        const gone = page.waitForResponse((r) => r.status() === 410);
        await page.getByRole('link', { name: '旧版说明' }).click();
        await gone;
        await expect(viewer.getByRole('link', { name: /打开原网页/ })).toHaveAttribute(
          'href',
          /example.org/,
        );
        for (const width of [1440, 390]) {
          await viewport(page, width);
          await shot(page, 'expired', width);
        }
        await viewer.getByText('返回会话').click();
        await viewport(page, 1440);
        await card.getByRole('button', { name: '预览', exact: true }).first().click();
        await expect(viewer.getByText('保留到材料库', { exact: true })).toBeVisible();
      }
      await show.click();
      const dialog = page.getByRole('dialog', { name: '精选保留到材料库' });
      const option = dialog.getByRole('checkbox', { name: /同时加入当前研发分支/ });
      if (branch) await expect(option).toBeChecked();
      else await expect(option).toHaveCount(0);
      const library = dialog.getByLabel(group.name);
      await expect(library).not.toBeChecked();
      await expect(dialog.getByLabel(/数据库升级指南/)).toBeChecked();
      const scroll = dialog.getByLabel(/升级案例 19/);
      await scroll.check();
      expect(await scroll.evaluate((el) => el.closest('div')!.scrollTop)).toBeGreaterThan(0);
      await scroll.uncheck();
      await dialog.getByLabel(/数据库升级指南/).scrollIntoViewIfNeeded();
      await library.check();
      for (const width of [1440, 390]) {
        await viewport(page, width);
        if (width === 1440) expect((await dialog.boundingBox())!.width).toBe(720);
        if (branch) await option.scrollIntoViewIfNeeded();
        await shot(page, branch ? 'branch-retain' : 'retain', width);
      }
      const submitted = page.waitForResponse((r) => r.url().endsWith(retain));
      await dialog.getByText('确认保留').click();
      let res = await submitted;
      if (branch) {
        expect(res.status(), await res.text()).toBe(409);
        expect(res.request().postDataJSON()).toMatchObject({
          research_task_id: task.id,
          branch_id: task.main_branch_id,
        });
        const retry = page.waitForResponse((r) => r.url().endsWith(retain));
        await shot(page, 'conflict', 390);
        await dialog.getByText('取消加入研发分支并继续保留').click();
        res = await retry;
      }
      expect(res.ok(), await res.text()).toBeTruthy();
      expect(res.request().postDataJSON()).toEqual({
        snapshot_ids: [expect.any(String)],
        collection_ids: [group.id],
      });
      expect((await res.json()).retained[0].collection_ids).toEqual([group.id]);
      await expect(dialog.getByText(/新保留到材料库（1）/)).toBeVisible();
      await shot(page, branch ? 'branch-receipt' : 'receipt', 390);
      await dialog.getByText('完成', { exact: true }).click();
      await viewport(page, 1440);
      await expect(card.getByText('已入材料库')).toHaveCount(1);
      if (!branch) {
        await expect(viewer.getByText('查看材料')).toBeVisible();
        await card.getByRole('button', { name: '预览', exact: true }).nth(1).click();
        await viewer.getByText('保留到材料库', { exact: true }).click();
        await expect(viewer.getByText('查看材料')).toBeVisible();
        await expect(card.getByText('已入材料库')).toHaveCount(2);
        await show.click();
        await dialog.getByLabel(/数据库升级指南/).check();
        const expired = dialog.getByLabel(/旧版发行说明/);
        await expect(expired).toBeDisabled();
        await expect(expired).not.toBeChecked();
        await expect(expired).toHaveAccessibleDescription(/已过期，无法保留到材料库/);
        const old = snapshots.find((row: {title:string;status:string})=>row.title.includes('旧版发行说明') && row.status==='expired');
        expect(old).toBeTruthy();
        const rejectExpired = await page.request.post(retain,{data:{snapshot_ids:[old.id],collection_ids:[group.id]}});
        expect(rejectExpired.ok()).toBeTruthy();
        const rejected = await rejectExpired.json();
        expect(rejected.retained).toEqual([]);
        expect(rejected.already_retained).toEqual([]);
        expect(rejected.failed).toMatchObject([{snapshot_id:old.id,reason:'expired'}]);
        await dialog.getByLabel(/升级案例 3/).check();
        await library.check();
        const validOnly = page.waitForResponse(r=>r.url().endsWith(retain));
        await dialog.getByText('确认保留').click();
        expect((await validOnly).request().postDataJSON().snapshot_ids).not.toContain(old.id);
        await expect(dialog.getByText(/新保留到材料库（1）/)).toBeVisible();
        await expect(dialog.getByText(/已在材料库中，已自动复用（1）/)).toBeVisible();
        await expect(dialog.getByText(/未能保留（0）/)).toBeVisible();
        await shot(page, 'three-buckets', 1440);
        await dialog.getByText('完成', { exact: true }).click();
        await page.getByRole('link', {name:'旧版说明'}).click();
        await expect(viewer.getByRole('link',{name:/打开原网页/})).toHaveAttribute('href',old.url);
        expect(old.url).toMatch(/example.org/);
      }
      const collections = await (await page.request.get('/api/retrieval/collections')).json();
      expect(collections.find((x: { id: string }) => x.id === group.id).source_count).toBe(
        branch ? 1 : 2,
      );
      await page.goto('/sources');
      await expect(page.getByRole('heading', { name: /已保存来源/ }).locator('span')).toHaveText(
        String(before + (branch ? 1 : 3)),
      );
      await expect(page.getByRole('article', { name: '数据库升级指南' }).first()).toBeVisible();
    },
  );
