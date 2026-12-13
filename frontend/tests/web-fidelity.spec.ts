import { expect, test } from '@playwright/test';

const sample = [
  '## Quickstart', '', '```python', 'builder.compile(checkpointer=saver)', '```', '',
  '| Option | Value |', '| --- | --- |', '| Mode | Local |', '',
  '![架构图](https://example.org/figure.svg)',
].join('\n');

for (const width of [1440, 390]) {
  test('web image in reader and chat drawer ' + width, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('https://example.org/figure.svg', route => {
      expect(route.request().headers().referer).toBeUndefined();
      return route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="400"><rect width="100%" height="100%" fill="#e5e7eb"/><text x="80" y="210" font-size="72" fill="#225d4d">Source → Markdown → Preview</text></svg>' });
    });
    // 复用隔离服务的会话和材料，只替换测试正文与图片，避免外网依赖。
    await page.route(/\/api\/(source-versions\/[^/]+\/content|web-snapshots\/[^/]+)/, async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (route.request().url().includes('web-snapshots')) {
        Object.assign(json, { content: sample, end: sample.length, total_chars: sample.length });
      } else json.text = sample;
      await route.fulfill({ response, json });
    });
    const { chat } = await (await request.post('/api/__offline/object-links')).json();
    for (const drawer of [false, true]) {
      if (drawer) {
        await page.goto('/chat/' + chat);
        await page.locator('.markdown').getByRole('link', { name: '网页快照', exact: true }).first().click();
        await expect(page.getByRole('region', { name: '资料查看器' })).toBeVisible();
        await expect(page).toHaveURL('/chat/' + chat);
      } else {
        await page.goto('/sources');
        await page.locator('.source-list-row').filter({ hasText: '网页阅读示例' }).getByRole('link', { name: '查看已保存正文' }).click();
      }
      const body = page.locator('.markdown').filter({ hasText: 'Quickstart' });
      await expect(body.getByRole('heading')).toHaveText('Quickstart');
      await expect(body.getByRole('table')).toContainText('Local');
      await expect(body.locator('pre')).toContainText('builder.compile');
      const img = body.getByRole('img', { name: '架构图' });
      await img.scrollIntoViewIfNeeded();
      await expect.poll(() => img.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1600);
      expect(await body.evaluate(el => {
        let scrolls = 0;
        for (let p: Element | null = el; p; p = p.parentElement) {
          if (p.scrollWidth > p.clientWidth + 1) return false;
          if (p.scrollHeight > p.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(p).overflowY)) scrolls++;
        }
        return scrolls <= 1;
      })).toBe(true);
      await page.screenshot({ path: '../artifacts/verification/current/screenshots/' + (drawer ? 'drawer-' : 'source-') + width + '.png' });
    }
    expect(errors).toEqual([]);
  });
}
