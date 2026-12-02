import { expect, type Locator } from '@playwright/test';

export async function chooseSelect(trigger: Locator, choice: string | { label: string }) {
  await trigger.click();
  const id = await trigger.getAttribute('aria-controls');
  expect(id).toBeTruthy();
  const list = trigger.page().locator(`[id=${JSON.stringify(id)}]`);
  const option = typeof choice === 'string'
    ? list.locator(`[role="option"][data-value=${JSON.stringify(choice)}]`)
    : list.getByRole('option', { name: choice.label, exact: true });
  await option.click();
}
