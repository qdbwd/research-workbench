import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { Select } from './Select';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('Select supports label, keyboard, outside click and FormData', async () => {
  const user = userEvent.setup();
  const changed = vi.fn();
  render(<form aria-label="设置">
    <label htmlFor="scope">范围</label>
    <Select id="scope" name="scope" defaultValue="all" onValueChange={changed}>
      <Select.Option value="all">全部</Select.Option>
      <Select.Option value="off" disabled>不可选</Select.Option>
      <Select.Option value="history">后台复盘</Select.Option>
    </Select>
    <button type="button">外部操作</button>
  </form>);
  const trigger = screen.getByRole('combobox', { name: '范围' });
  await user.click(trigger);
  expect(within(screen.getByRole('listbox')).getByRole('option', { selected: true })).toHaveTextContent('全部');
  await user.keyboard('{ArrowDown}{Enter}');
  expect(changed).toHaveBeenCalledWith('history');
  expect(new FormData(screen.getByRole<HTMLFormElement>('form', { name: '设置' })).get('scope')).toBe('history');
  await user.keyboard('{ArrowUp}{ArrowUp}{Escape}');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger).toHaveTextContent('后台复盘');
  await user.click(trigger);
  await user.click(screen.getByRole('option', { name: '全部' }));
  expect(trigger).toHaveTextContent('全部');
  await user.click(trigger);
  await user.click(screen.getByRole('button', { name: '外部操作' }));
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('disabled Select excludes its value from FormData and cannot expand', async () => {
  const user = userEvent.setup();
  render(<form aria-label="设置"><Select aria-label="范围" name="scope" disabled>
    <Select.Option value="all">全部</Select.Option>
  </Select></form>);
  const trigger = screen.getByRole('combobox', { name: '范围' });
  expect(trigger).toBeDisabled();
  await user.click(trigger);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(new FormData(screen.getByRole<HTMLFormElement>('form', { name: '设置' })).has('scope')).toBe(false);
});

test('multiple Select preserves option order, required validation and repeated form values', async () => {
  const user = userEvent.setup();
  const submitted = vi.fn();
  render(<form aria-label="设置" onSubmit={event => {
    event.preventDefault();
    submitted(new FormData(event.currentTarget).getAll('tasks'));
  }}>
    <Select aria-label="前置任务" name="tasks" multiple required>
      <Select.Option value="first">前置 A</Select.Option>
      <Select.Option value="second">前置 B</Select.Option>
    </Select>
    <button>提交</button>
  </form>);
  await user.click(screen.getByRole('button', { name: '提交' }));
  expect(submitted).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('请选择一项');
  await user.click(screen.getByRole('combobox', { name: '前置任务' }));
  await user.click(screen.getByRole('option', { name: '前置 B' }));
  await user.click(screen.getByRole('option', { name: '前置 A' }));
  await user.click(screen.getByRole('button', { name: '提交' }));
  expect(submitted).toHaveBeenCalledWith(['first', 'second']);
});

test('long Select measures its natural height before opening upward', async () => {
  render(<Select aria-label="范围">
    {Array.from({ length: 15 }, (_, index) => <Select.Option value={index} key={index}>选项 {index}</Select.Option>)}
  </Select>);
  const trigger = screen.getByRole('combobox');
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({
    x: 10, y: window.innerHeight - 130, width: 100, height: 30,
  }));
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(450);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Math.min(450, parseInt(this.style.maxHeight, 10));
  });
  await userEvent.click(trigger);
  const listbox = screen.getByRole('listbox');
  expect(listbox).toHaveAttribute('data-placement', 'above');
  expect(listbox.style.maxHeight).toBe('252px');
  expect(listbox.style.top).toBe(String(window.innerHeight - 130 - 252 - 6) + 'px');
});

test('scrollbar pointer interaction keeps Select open while outside focus dismisses it', async () => {
  render(<>
    <Select aria-label="范围"><Select.Option value="all">全部</Select.Option></Select>
    <button>外部操作</button>
  </>);
  const trigger = screen.getByRole('combobox');
  await userEvent.click(trigger);
  const listbox = screen.getByRole('listbox');
  fireEvent.pointerDown(listbox);
  fireEvent.focusOut(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('listbox')).toBe(listbox);
  fireEvent.focusIn(screen.getByRole('button', { name: '外部操作' }));
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('choosing option zero emits its value when the controlled value is missing', async () => {
  const changed = vi.fn();
  render(<Select value="stale" onValueChange={changed}>
    <Select.Option value="all">全部</Select.Option>
    <Select.Option value="some">部分</Select.Option>
  </Select>);
  await userEvent.click(screen.getByRole('combobox'));
  await userEvent.click(screen.getByRole('option', { name: '全部' }));
  expect(changed).toHaveBeenCalledExactlyOnceWith('all');
});
