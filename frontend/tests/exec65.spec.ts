import { expect, test, type Page } from '@playwright/test';

async function capture(page: Page, scene: string, width: number) {
  expect(
    await page.evaluate(() =>
      Math.max(
        document.documentElement.scrollWidth,
        ...Array.from(
          document.querySelectorAll('main,dialog[open]'),
          (n) => innerWidth + n.scrollWidth - n.clientWidth,
        ),
      ),
    ),
  ).toBeLessThanOrEqual(width);
  await page.screenshot({
    path: '../artifacts/verification/current/screenshots/exec65-' + scene + '-' + width + '.png',
    animations: 'disabled',
  });
}

for (const width of [1440, 390]) {
  test('真实在线编辑、冲突与历史复盘 ' + width, async ({ page, request, context }) => {
    test.setTimeout(75000);
    page.setDefaultTimeout(6500);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const name = 'exec65-field-notes-' + width,
      url = '/api/skills/' + name;
    const errors: string[] = [],
      expected409: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (
        m.location().url.endsWith(url + '/content') &&
        /^Failed to load resource:.*409/.test(m.text())
      )
        expected409.push(m.text());
      else errors.push(m.text());
    });
    const form = new FormData();
    form.append(
      'files',
      new Blob(['---\nname: ' + name + '\ndescription: 核对材料\n---\n原始检查步骤\n']),
      'SKILL.md',
    );
    form.append('files', new Blob(['附录旧版\n']), 'references/checklist.md');
    const staged = await request.post('/api/skills/imports', { multipart: form });
    expect(staged.status()).toBe(201);
    expect(
      (await request.post('/api/skills/imports/' + (await staged.json()).id + '/commit')).ok(),
    ).toBeTruthy();
    await page.goto('/skills');
    const card = page.getByRole('article', { name, exact: true }),
      d = page.getByRole('dialog');
    const body = d.getByRole('textbox', { name: '技能正文' }),
      desc = d.getByRole('textbox', { name: /用途说明/ });
    const button = (label: string) => d.getByRole('button', { name: label, exact: true });
    await card.getByRole('button', { name: '查看正文' }).click();
    await button('编辑正文').click();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await expect(body).toHaveValue('原始检查步骤\n');
    await desc.fill('核实原始凭证');
    await body.fill('---\n## 修订后的清单\n逐项查看。');
    await expect(d).toHaveCSS('width', width === 390 ? '374px' : '780px');
    await expect(d.locator('footer')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await capture(page, 'editor', width);
    await button('实时预览').click();
    await expect(d.getByRole('heading', { name: '修订后的清单' })).toBeVisible();
    await capture(page, 'preview', width);
    await button('编辑').click();
    await expect(body).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(button('确认放弃')).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await capture(page, 'discard', width);
    await button('继续编辑').click();
    await button('保存修改').click();
    await expect(d).toHaveCount(0);
    await page.reload();
    await card.getByRole('button', { name: '编辑正文' }).click();
    await expect(body).toHaveValue('---\n## 修订后的清单\n逐项查看。');
    await expect(desc).toHaveValue('核实原始凭证');
    await d.getByRole('combobox', { name: '编辑文件' }).click();
    await page.getByRole('option', { name: 'references/checklist.md' }).click();
    await expect(body).toHaveValue('附录旧版\n');
    await expect(desc).toHaveCount(0);
    await body.fill('验收后附录');
    await body.press('Control+Enter');
    await expect(d).toHaveCount(0);
    expect(
      await (await request.get(url + '/resource?path=references%2Fchecklist.md')).json(),
    ).toMatchObject({ content: '验收后附录' });
    await card.getByRole('button', { name: '编辑正文' }).click();
    await expect(body).toHaveValue(/修订后的清单/);
    await body.fill('我的冲突草稿');
    const current = await (await request.get(url)).json();
    expect(
      (
        await request.patch(url + '/content', {
          data: { expected_revision: current.revision, content: '来自另一工作区的正文' },
        })
      ).ok(),
    ).toBeTruthy();
    const waiting = page.waitForResponse(
      (r) => r.url().endsWith(url + '/content') && r.request().method() === 'PATCH',
    );
    await button('保存修改').click();
    expect((await waiting).status()).toBe(409);
    await expect(body).toHaveValue('我的冲突草稿');
    await expect(button('保存修改')).toBeDisabled();
    await capture(page, 'conflict', width);
    await button('复制我的草稿').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('我的冲突草稿');
    await button('放弃草稿并加载最新内容').click();
    await expect(body).toHaveValue('来自另一工作区的正文');
    await button('取消').click();

    // 复用既有真实 PG 历史夹具，旧回执引用深度研究技能的第 4 版；在线编辑只走 manual_import。
    const other = '/api/skills/deep-research';
    const get = async (path: string) => (await request.get(path)).json();
    let real = await get(other);
    while (real.revision < 4) {
      const write = await request.patch(other + '/content', {
        data: {
          expected_revision: real.revision,
          content: real.body + '\n核对第 ' + real.revision + ' 项材料。',
        },
      });
      expect(write.ok()).toBeTruthy();
      real = await get(other);
    }
    const fixture = await request.post('/api/__offline/batch-a-ui');
    expect(fixture.ok()).toBeTruthy();
    const { conversation_id } = await fixture.json();
    const stale = await request.patch(other + '/content', {
      data: { expected_revision: real.revision, content: real.body + '\n本次复查 ' + width },
    });
    expect(stale.ok()).toBeTruthy();
    const history = await get('/api/evolution/changes?conversation_id=' + conversation_id);
    expect(history.find((v: { target_kind: string }) => v.target_kind === 'skill')).toMatchObject({
      applied_revision: 4,
      can_rollback: false,
      rollback_unavailable_reason: 'superseded',
    });
    await page.goto('/memories?tab=reviews');
    await page.getByRole('combobox', { name: '变更状态' }).click();
    await page.getByRole('option', { name: /^已应用/ }).click();
    const change = page
      .getByRole('article')
      .filter({ hasText: '在材料访问受限时明确标注不可读片段。' })
      .first();
    await expect(change.getByRole('button', { name: '单项回滚' })).toHaveCount(0);
    const link = change.getByRole('link', { name: '去编辑技能 ↗' });
    await expect(link).toHaveAttribute('href', '/skills?edit=deep-research');
    await link.scrollIntoViewIfNeeded();
    await capture(page, 'review', width);
    await link.click();
    await expect(body).toHaveValue(/本次复查/);
    await body.fill('依据旧复盘重新整理的正文 ' + width);
    await button('保存修改').click();
    await expect(d).toHaveCount(0);
    await expect(page).toHaveURL(/\/skills$/);
    expect((await get(other)).body).toBe('依据旧复盘重新整理的正文 ' + width);
    for (const state of ['locked', 'archived', 'missing']) {
      let rev = (await get(url)).revision;
      if (state === 'locked')
        expect(
          (
            await request.patch(url + '/protection', {
              data: { expected_revision: rev, protection_level: 'locked' },
            })
          ).ok(),
        ).toBeTruthy();
      if (state === 'archived') {
        expect(
          (
            await request.patch(url + '/protection', {
              data: { expected_revision: rev, protection_level: 'normal' },
            })
          ).ok(),
        ).toBeTruthy();
        rev = (await get(url)).revision;
        expect(
          (await request.post(url + '/archive', { data: { expected_revision: rev } })).ok(),
        ).toBeTruthy();
      }
      await page.goto('/skills?edit=' + (state === 'missing' ? 'exec65-absent' : name));
      await expect(page.getByRole('alert')).toContainText(
        state === 'locked' ? '锁定' : state === 'archived' ? '归档' : '不存在',
      );
      await expect(d).toHaveCount(0);
      await expect(page).toHaveURL(/\/skills$/);
      await page.getByRole('button', { name: '关闭提示' }).click();
    }
    expect(errors).toEqual([]);
    expect(expected409.length).toBeLessThanOrEqual(1);
  });
}
