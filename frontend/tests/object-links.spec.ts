import { expect, test, type Page } from '@playwright/test';

const directory = process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots';
const viewer = (page: Page) => page.getByRole('region', { name: '资料查看器' });

for (const width of [1440, 1280, 390]) {
  const mobile = width === 390;
  const shot = async (page: Page, name: string) => {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: directory + '/' + name + '-' + width + '.png' });
  };
  const close = async (page: Page, name: string) => {
    if (mobile) expect((await viewer(page).boundingBox())!.width).toBe(width);
    await viewer(page).getByRole('button', {name: mobile ? name : '收起右侧分栏'}).click();
    await expect(viewer(page)).toHaveCount(0);
  };

  test('object links, deleted material, map and chat ' + width, async ({page, request}) => {
    test.setTimeout(100000);
    await page.setViewportSize({width,height:mobile ? 844 : 960});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => { if (r.status() >= 500) errors.push(r.url()); });
    const seed = await request.post('/api/__offline/object-links');
    expect(seed.ok(), await seed.text()).toBeTruthy();
    const {article, other, old, link, stale, chat} = await seed.json();
    const path = '/api/assets/source/' + old;
    const preview = await (await request.get(path + '/deletion-preview')).json();
    const job = await request.post(path + '/deletion', {data:{expected_version:preview.version}});
    expect(job.ok(), await job.text()).toBeTruthy();
    const done = await request.post('/api/__offline/asset-cleanup/' + (await job.json()).id);
    expect((await done.json()).status).toBe('completed');
    await page.goto('/knowledge/' + article);
    const pane = viewer(page);
    await page.getByRole('link',{name:'配置依据'}).click();
    await expect(pane.getByText('全文结束')).toBeAttached();
    await shot(page,'article');
    await pane.getByText('恢复手册').click();
    await expect(pane.getByText('恢复前应核对已提交的版本。')).toBeVisible();
    await expect(pane.getByRole('tab')).toHaveCount(2);
    await shot(page,'nested');
    if (mobile) await close(page,'返回文章');
    await page.getByText('旧版材料').click();
    await expect(pane.getByText('原资料已从材料库移除')).toBeVisible();
    await shot(page,'deleted');
    if (mobile) {
      await page.keyboard.press('Escape');
      await expect(pane).toHaveCount(0);
    } else {
      await pane.getByRole('tab',{name:'配置依据'}).click();
      await page.getByRole('button',{name:'编辑',exact:true}).click();
      const editor = page.getByLabel('Markdown 正文');
      await editor.fill(await editor.inputValue() + '\n\n已完成容量复核。');
      await expect(pane.getByText('全文结束')).toBeAttached();
      await shot(page,'editor');
      const saved = page.waitForResponse(r => r.url().endsWith('/edits'));
      await page.getByText('保存新版本').click();
      expect((await saved).status()).toBe(200);
      await expect(page.getByText('版本 V2')).toBeVisible();
      await expect(page.getByText('已完成容量复核。')).toBeVisible();
      await close(page,'返回文章');
    }
    await page.getByText('恢复与演练',{exact:true}).click();
    await expect(pane.getByText('恢复前应核对已提交的版本。')).toBeVisible();
    await close(page,'返回文章');
    await page.getByText('打开整页').click();
    await expect(page).toHaveURL('/knowledge/' + other);
    await expect(pane).toHaveCount(0);

    const conversation = await (await request.post('/api/conversations',{data:{title:'容量评审'}})).json();
    const task = await (await request.post('/api/conversations/' + conversation.id + '/research-task',
      {data:{auto_run:false, operation_id:'start',goal:'核查支付网关容量'}})).json();
    const map = '/api/research-tasks/' + task.id + '/map';
    let revision = task.head.id, first = '';
    for (const question of ['A. 连接池容量是否充足？','B. 分阶段扩容']) {
      const response = await request.post(map,{data:{operation_id:question,expected_control_version:task.control_version,
        expected_revision_id:revision,operation:{action:'save',node:{question,status:'resolved',reason:'核对配置',
          conclusion:'容量核对见' + link,criteria:'比对并发量',details:'原有基线见' + stale}}}});
      expect(response.ok(), await response.text()).toBe(true);
      const result = (await response.json()).map;
      revision = result.revision_id;
      first ||= result.nodes[0].id;
    }
    await page.goto('/research/' + task.id + '?tab=map&node=' + first);
    const tree = page.getByRole('heading',{name:'研究主题',exact:true});
    await expect(tree).toBeVisible();
    await page.getByRole('link',{name:'配置依据'}).click();
    await expect(pane.getByText('全文结束')).toBeAttached();
    await expect(page.getByText(/参考资料与链接|历史引用资料|附带摘录与回执|展开 Markdown/)).toHaveCount(0);
    if (!mobile) {
      await expect(tree).toHaveCount(0);
      const bar = page.getByText('切换主题 (2)');
      await bar.scrollIntoViewIfNeeded();
      expect((await page.locator('.object-primary').boundingBox())!.width).toBeGreaterThan(460);
      await shot(page,'map');
      await bar.click();
      await page.getByRole('button',{name:'B. 分阶段扩容'}).click();
      await expect(page.getByRole('heading',{name:'B. 分阶段扩容'})).toBeVisible();
    } else await shot(page,'map');
    await close(page,'返回地图');
    await expect(tree).toBeVisible();
    await page.getByRole('button',{name:'编辑主题'}).click();
    await page.getByRole('textbox',{name:'结论',exact:true}).fill('修订后的配置结论');
    await page.getByText('保存修改').click();
    await expect(page.getByText('修订后的配置结论',{exact:true}).last()).toBeVisible();
    await page.getByRole('combobox',{name:'快捷修改主题状态'}).click();
    const changed = page.waitForResponse(r => r.url().endsWith(map) && r.request().method()==='POST');
    await page.getByRole('option',{name:'待复核'}).click();
    expect((await changed).status()).toBe(200);
    await expect(page.getByRole('combobox',{name:'快捷修改主题状态'})).toContainText('待复核');
    await shot(page,'map-saved');

    const deliveryChat = await (await request.post('/api/conversations',{data:{title:'评审结论'}})).json();
    const base = '/api/conversations/' + deliveryChat.id;
    const research = await (await request.post(base + '/research-task',
      {data:{auto_run:false,operation_id:'review',goal:'审查压测峰值'}})).json();
    const run = await (await request.post(base + '/messages',
      {data:{content:'提交评审结论',request_key:'report-' + deliveryChat.id}})).json();
    expect(run.id, JSON.stringify(run)).toBeTruthy();
    const submit = await request.post('/api/__offline/research-delivery/' + run.id + '?with_object=true');
    expect((await submit.json()).outcome?.kind).toBe('research_delivery');
    await page.goto('/research/' + research.id + '?tab=deliveries');
    for (const section of ['.markdown', '[aria-label="固定证据与资料"]']) {
      await page.locator(section).getByRole('link',{name:'压测记录',exact:true}).click();
      await expect(pane.getByText('连接池峰值为八十。')).toBeVisible();
      await shot(page, section === '.markdown' ? 'delivery' : 'anchor');
      await close(page,'返回成果');
    }

    await page.goto('/chat/' + chat);
    const input = page.getByRole('textbox',{name:'发送给研发助手的消息'});
    await input.fill('保留输入草稿');
    for (const [index, name] of ['配置依据','知识文章','网页快照'].entries()) {
      await page.locator('.markdown').getByRole('link',{name,exact:true}).first().click();
      await expect(pane.getByRole('tab')).toHaveCount(index+1);
      await expect(pane.getByText(['全文结束','容量基线','网页快照正文'][index],{exact:true})).toBeAttached();
      await shot(page,'chat-' + index);
      if (mobile) await close(page,'返回会话');
    }
    if (!mobile) {
      const leftBox = await page.locator('.composer-toolbar-left').boundingBox();
      const rightBox = await page.locator('.composer-toolbar-right').boundingBox();
      expect(leftBox && rightBox).toBeTruthy();
      expect(
        leftBox!.x + leftBox!.width <= rightBox!.x + 1 ||
        leftBox!.y + leftBox!.height <= rightBox!.y + 1,
      ).toBe(true);
    }
    await expect(input).toHaveValue('保留输入草稿');
    expect(errors).toEqual([]);
  });
}
