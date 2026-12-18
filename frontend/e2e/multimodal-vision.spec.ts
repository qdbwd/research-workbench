import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';

test('M14 真实上传、移除暂存、图文发送、灯箱及代码区间直达', async ({ page }) => {
  const screenshotDir = fileURLToPath(new URL('../../artifacts/verification/current/', import.meta.url));
  mkdirSync(screenshotDir, {recursive: true});
  const pageErrors: string[] = [], consoleErrors: string[] = [], serverErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', item => { if (item.type() === 'error') consoleErrors.push(item.text()); });
  page.on('response', response => { if (response.status() >= 500) serverErrors.push(response.status() + ' ' + response.url()); });
  const ext = '/api/conversations';
  const created = await page.request.post(ext, { data: { title: 'EXEC-46 真实图片与代码预览' } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.goto('/chat/' + id);
  const png = {
    name: 'diagram.png',
    mimeType: 'image/png',
    buffer: readFileSync(new URL('./fixtures/diagram.png', import.meta.url)),
  };
  const upload = async (name: string) => {
    await page.getByRole('button', { name: '更多设置与材料' }).click();
    const picker = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: '添加图片' }).click();
    const response = page.waitForResponse(
      (r) => r.url().endsWith(ext + '/' + id + '/attachments') && r.request().method() === 'POST',
    );
    await (await picker).setFiles({ ...png, name });
    const res = await response;
    expect(res.status()).toBe(201);
    return await res.json();
  };
  const researchImage = await upload('research-clear.png');
  await page.locator('#message').fill('研发目标');
  await page.getByRole('button', {name:'更多设置与材料'}).click();
  await page.getByRole('menuitem', {name:'研发模式',exact:true}).click();
  await expect(page.getByText(/发起研发专题仅支持文字/)).toBeVisible();
  const clearResult = page.waitForResponse(r=>r.request().method()==='DELETE' && r.url().endsWith('/attachments/'+researchImage.id));
  await page.getByRole('button', {name:'移除全部图片'}).click();
  expect((await clearResult).status()).toBe(200);
  await expect(page.locator('#message')).toHaveValue('研发目标');
  await page.getByRole('button',{name:'关闭研发模式'}).click();
  await upload('diagram.png');
  const staged = await upload('remove.png');
  const deleted = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().endsWith('/attachments/' + staged.id),
  );
  await page.getByRole('button', { name: '移除图片 remove.png' }).click();
  expect((await deleted).status()).toBe(200);
  await page.locator('#message').fill('[核对脚本](/files?path=outputs%2Freader-example.py#L2-L3) [核对工作区图](/files?path=outputs%2Fdiagram.png)');
  const sent = page.waitForResponse(
    (r) => r.url().endsWith(ext + '/' + id + '/messages') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await sent).ok()).toBeTruthy();
  await page.reload();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.getByRole('button', { name: '大图预览：diagram.png' }).click();
    const photo = page.getByRole('dialog').locator('img');
    await expect.poll(() => photo.evaluate((n: HTMLImageElement) => n.naturalWidth)).toBe(640);
    await expect(page.locator('body')).toHaveCSS('overflow','hidden');
    await expect(page.getByRole('link',{name:'下载原图'})).toHaveCSS('white-space','nowrap');
    await page.screenshot({
      path: join(screenshotDir, 'exec46-lightbox-' + width + '.png'),
    });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('link', { name: '核对脚本' }).click();
    await expect(page.locator('.focused-line')).toHaveCount(2);
    await expect(page.locator('.focused-line').last()).toHaveAttribute('data-line', '3');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await page.screenshot({
      path: join(screenshotDir, 'exec46-lines-' + width + '.png'),
    });
    await page.reload();
    const downloading = page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname === '/api/workspace/download' && url.searchParams.get('path') === 'outputs/diagram.png';
    });
    await page.getByRole('link', {name: '核对工作区图'}).click();
    const receipt = await downloading;
    expect(receipt.status()).toBe(200);
    expect(receipt.headers()['content-type']).toMatch(/^application\/octet-stream\b/);
    expect(receipt.headers()['x-content-type-options']).toBe('nosniff');
    const workspacePhoto = page.getByRole('tabpanel').getByRole('img', {name: 'diagram.png'});
    await expect(workspacePhoto).toHaveAttribute('src', /^blob:/);
    await expect.poll(()=>workspacePhoto.evaluate((n:HTMLImageElement)=>[n.naturalWidth,n.naturalHeight])).toEqual([640,332]);
    await page.reload();
  }
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(serverErrors).toEqual([]);
});
