import type { Page } from '@playwright/test';

export async function openConversationActions(page: Page, id: string) {
  const mobile = (page.viewportSize()?.width ?? 1440) < 768;
  if (mobile) await page.getByRole('button', { name: '最近对话', exact: true }).click();
  const directory = page.locator(mobile ? '.mobile-conversations' : '.recent');
  await directory.locator(`a[href="/chat/${id}"]`).click({ button: 'right' });
}
