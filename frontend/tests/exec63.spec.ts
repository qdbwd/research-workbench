import { expect, test, type Page } from '@playwright/test';
import { chooseSelect } from './choose-select';

async function shot(page: Page, name: string) {
  const width = page.viewportSize()!.width;
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({ path: (process.env.KNOWLEDGEOPS_BROWSER_SCREENSHOTS ?? '../artifacts/verification/current/screenshots') +
    '/exec63-' + name + '-' + width + '.png', animations: 'disabled' });
}
async function whiteCapsule(item: import('@playwright/test').Locator) {
  await expect(item).toHaveCSS('background-color','rgb(255, 255, 255)');
  await expect(item).toHaveCSS('border-top-width','1px');
  await expect(item).toHaveCSS('border-top-color','rgb(229, 231, 235)');
}
for (const width of [390, 1440]) {
  test('导航与分区保持直达 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/tools');
    if (width === 390) {
      const bar = page.locator('aside.sidebar');
      expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(58);
      for (const name of ['展开导航菜单', '搜索全部会话', '最近对话']) {
        await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
      }
      await shot(page, 'topbar');
      await bar.getByRole('button', { name: '展开导航菜单' }).click();
      const drawer = page.getByRole('dialog', { name: '导航菜单' });
      await expect(drawer.getByRole('navigation', { name:'主要功能' }).getByRole('link')).toHaveCount(5);
      await expect(drawer.getByRole('navigation', { name:'管理' }).getByRole('link')).toHaveCount(2);
      expect((await drawer.boundingBox())!.x).toBeLessThan(1);
      await shot(page, 'navigation');
      await drawer.getByRole('link', { name:'知识库',exact:true }).click();
      await expect(drawer).toHaveCount(0);
      await expect(page).toHaveURL(/knowledge$/);
    } else {
      await expect(page.getByRole('navigation', {name:'主要功能'})).toBeVisible();
      await expect(page.getByRole('button', {name:'展开导航菜单'})).toHaveCount(0);
    }
    await page.goto('/tools');
    const link = page.getByRole('link', {name:/前往技能管理/});
    await expect(link).toHaveAttribute('href','/skills');
    if(width===390) await whiteCapsule(page.getByRole('navigation',{name:'智能体设置'}).getByRole('link',{name:'技能',exact:true}));
    await shot(page,'tools-tabs');
    await link.click();
    await expect(page.getByRole('searchbox', {name:'搜索技能'})).toBeVisible();
    const skill = page.locator('article').first();
    await expect(skill).toBeVisible();
    await skill.getByRole('button', {name:/更多/}).click();
    await shot(page,'skill-actions');
    await page.goto('/sources');
    await expect(page.getByRole('tablist', {name:'材料与来源分区'})).toBeVisible();
    if(width===390) await whiteCapsule(page.getByRole('tab',{name:'数据与模型',exact:false}));
    await shot(page,'source-tabs');
  });
  test('技能预览与工具组子步骤保持单层 '+width,async({page})=>{
    await page.setViewportSize({width,height:width===390?844:900});
    await page.goto('/skills');
    await page.getByRole('button',{name:'导入技能',exact:true}).click();
    let d=page.getByRole('dialog');
    await d.getByLabel('选择 SKILL.md 或 ZIP').setInputFiles({name:'SKILL.md',mimeType:'text/markdown',
      buffer:Buffer.from('---\nname: exec63-check\ndescription: 核对本地说明\n---\n# 核对步骤\n只读离线说明。')});
    await d.getByRole('button',{name:'检查并预览'}).click();
    await d.getByRole('button',{name:/完整文件清单/}).click();
    await d.getByRole('button',{name:'查看将保存的 SKILL.md'}).click();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await d.getByText('只读离线说明。',{exact:false}).last().scrollIntoViewIfNeeded();
    await shot(page,'inline-skill');
    await page.goto('/tools');
    await page.getByRole('button',{name:'管理工具组'}).click();
    d=page.getByRole('dialog',{name:'管理工具组'});
    await d.getByRole('button',{name:'创建工具组'}).click();
    const step=d.getByRole('region',{name:'创建工具组',exact:true});
    await step.getByRole('button',{name:'选择组内工具'}).click();
    await expect(d.getByRole('region',{name:'组内工具',exact:true})).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await shot(page,'inline-group');
    await page.keyboard.press('Escape');
    await expect(step).toBeVisible();
    await page.goto('/mcp');
    await page.getByRole('button',{name:'导入 MCP 配置',exact:true}).click();
    d=page.getByRole('dialog');
    await d.getByLabel('配置 JSON',{exact:true}).fill(JSON.stringify({name:'本地检查',command:'python',args:['-V']}));
    await d.getByRole('button',{name:'检查配置'}).click();
    await d.getByRole('button',{name:'查看非秘密配置'}).click();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await shot(page,'inline-mcp');
  });
  test('知识新建及材料重命名删除 ' + width, async ({page,request}) => {
    await page.setViewportSize({width,height:width===390?844:900});
    const name='EXEC63-' + width;
    await page.goto('/knowledge');
    await page.getByRole('button',{name:'新建文章',exact:true}).first().click();
    const form=page.getByRole('dialog');
    await form.getByLabel('文章标题').fill(name);
    await form.getByLabel(/正文/).fill('已发布正文 '+name);
    await shot(page,'article-create');
    const saved=page.waitForResponse(r=>r.url().endsWith('/api/knowledge')&&r.request().method()==='POST');
    await form.getByRole('button',{name:/创建文章|保存文章|发布文章/}).click();
    expect((await saved).status()).toBe(201);
    await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
    const src=await (await request.post('/api/sources/text',{data:{title:name,content:'材料 '+name}})).json();
    await page.goto('/sources/'+src.id);
    await page.getByRole('button',{name:'重命名',exact:true}).click();
    await form.getByRole('textbox').fill('改名'+name);
    await shot(page,'source-rename');
    await form.getByRole('button',{name:/保存|确认重命名/}).click();
    await expect(page.getByRole('heading',{name:'改名'+name})).toBeVisible();
    await page.getByRole('button',{name:'删除材料',exact:true}).click();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await form.getByRole('button',{name:/确认删除|移除材料/}).click();
    await expect(page).toHaveURL(/\/sources$/);
  });
  test('指定主题记忆与类别行内确认 ' + width,async({page})=>{
    await page.setViewportSize({width,height:width===390?844:900});
    await page.goto('/memories');
    await expect(page.getByRole('navigation',{name:'记忆与进化视图'})).toBeVisible();
    if(width===390) await whiteCapsule(page.getByRole('navigation',{name:'记忆与进化视图'}).getByRole('button',{name:/复盘/}).first());
    await shot(page,'memory-tabs');
    await page.getByRole('button',{name:'新增记忆'}).click();
    const d=page.getByRole('dialog');
    await chooseSelect(d.getByRole('combobox',{name:'适用范围'}),'topic');
    await d.getByLabel(/指定主题名称/).fill('主题'+width);
    await d.getByRole('textbox',{name:/记忆正文|记忆内容/}).fill('记忆正文'+width);
    const receipt=page.waitForResponse(r=>r.url().endsWith('/api/memories')&&r.request().method()==='POST');
    await d.getByRole('button',{name:'保存新增'}).click();
    expect((await receipt).ok()).toBeTruthy();
    const card=page.getByRole('article').filter({hasText:'记忆正文'+width}).first();
    await card.getByRole('button',{name:/更多/}).click();
    await shot(page,'memory-actions');
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'管理类别'}).click();
    const category='示例'+width;
    await d.getByRole('textbox').first().fill(category);
    await d.getByRole('button',{name:'新增类别'}).click();
    const row=d.getByRole('textbox',{name:'类别名称 '+category}).locator('xpath=ancestor::form');
    await row.getByRole('button',{name:/删除/}).click();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await expect(d.getByRole('button',{name:'保留类别',exact:true})).toBeFocused();
    await expect(d.getByRole('button',{name:'保留类别',exact:true})).toBeInViewport();
    await shot(page,'inline-category');
  });
}

for (const width of [390, 1440]) {
  test('下载队列紧凑双组布局 '+width, async ({page})=>{
    await page.setViewportSize({width,height:width===390?844:900});
    await page.goto('/sources?tab=downloads');
    const header=page.getByRole('region',{name:'下载队列操作'});
    const clear=header.getByRole('button',{name:'清空已结束记录'});
    const policy=header.getByRole('link',{name:/白名单与配额策略/});
    await expect(clear).toBeDisabled();
    await expect(clear).toHaveAccessibleDescription(/暂无已结束记录可清空/);
    await expect(page.locator('.loading')).toHaveCount(0);
    await expect(policy).toBeVisible();
    await expect(clear).toBeVisible();
    const policyHandle=await policy.elementHandle();
    const clearHandle=await clear.elementHandle();
    // 同一布局帧读取两组及两按钮，避免异步提示更新使两次坐标取样跨帧。
    const {boxes,policyBox,clearBox}=await header.evaluate((el,handles)=>{
      const box=(node:Element)=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,y:r.y,height:r.height};};
      return {boxes:Array.from(el.children).map(box),policyBox:box(handles.policy),clearBox:box(handles.clear)};
    },{policy:policyHandle,clear:clearHandle});
    expect(boxes).toHaveLength(2);
    if (width===1440) expect(boxes[0].right).toBeLessThanOrEqual(boxes[1].left);
    if (width===1440) expect(Math.abs(policyBox.y-clearBox.y)).toBeLessThan(2);
    else expect(clearBox.height).toBeGreaterThanOrEqual(36);
    await shot(page,'download-queue');
  });
}

test('R1 真实移动导航关闭鉴权无页脚',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto('/tools');
  await page.getByRole('button',{name:'展开导航菜单'}).click();
  const drawer=page.getByRole('dialog',{name:'导航菜单'});
  await expect(drawer.locator('footer')).toHaveCount(0);
});
test('R1 真实受保护的移动导航退出确认取消和 Escape 返回菜单触发器',async({page})=>{
  test.skip(process.env.KNOWLEDGEOPS_TEST_OPERATIONS!=='1','需既有隔离受保护实例');
  await page.setViewportSize({width:390,height:844});
  await page.goto('http://127.0.0.1:4174/system');
  await page.getByLabel('管理员用户名',{exact:true}).fill('admin');
  await page.getByLabel('密码',{exact:true}).fill(process.env.BROWSER_TEST_PASSWORD!);
  await page.getByRole('button',{name:'登录工作台',exact:true}).click();
  const opener=page.getByRole('button',{name:'展开导航菜单'});
  await opener.click();
  const drawer=page.getByRole('dialog',{name:'导航菜单'});
  await expect(drawer.getByText('访问保护已开启',{exact:true})).toBeVisible();
  for(const key of ['取消','Escape']){
    await drawer.getByRole('button',{name:'退出',exact:true}).click();
    const confirm=page.getByRole('dialog',{name:'确认退出登录？'});
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await expect(confirm).toBeVisible();
    if(key==='Escape') await page.keyboard.press('Escape');
    else await confirm.getByRole('button',{name:'取消',exact:true}).click();
    await expect(opener).toBeFocused();
    if(key==='取消') await opener.click();
  }
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});
for(const width of [390,1440]){
  test('R1 技能菜单无框等宽且视口内 '+width,async({page})=>{
    await page.setViewportSize({width,height:width===390?844:900});
    await page.goto('/skills');
    const opener=page.getByRole('article').last().getByRole('button',{name:'更多操作',exact:true});
    await opener.evaluate(el=>el.scrollIntoView({block:'end'}));
    await opener.click();
    const menu=page.getByRole('article').last().getByRole('group',{name:'更多操作',exact:true});
    await expect(menu).toBeVisible();
    const b=(await menu.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(8);
    expect(b.x+b.width).toBeLessThanOrEqual(width-8);
    expect(b.y).toBeGreaterThanOrEqual(8);
    expect(b.y+b.height).toBeLessThanOrEqual((page.viewportSize()!.height)-8);
    const rows=await menu.getByRole('button').evaluateAll(es=>es.map(e=>{
      const r=e.getBoundingClientRect(),c=getComputedStyle(e);
      return {width:r.width,height:r.height,border:c.borderTopWidth};
    }));
    expect(rows.length).toBeGreaterThan(2);
    expect(new Set(rows.map(r=>Math.round(r.width))).size).toBe(1);
    expect(rows.every(r=>r.border==='0px')).toBe(true);
    if(width===390) expect(rows.every(r=>r.height>=36)).toBe(true);
  });
}
