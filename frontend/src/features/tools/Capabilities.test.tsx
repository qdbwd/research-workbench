import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { FeatureGuide } from '../../shared/ui/FeatureGuide';
import { CapabilityDetails } from './CapabilityDetails';
import { CapabilitySelector, type CapabilityChoice } from './CapabilitySelector';

const browser: CapabilityChoice = { id: 'builtin:browser_navigate', name: 'browser_navigate', display_name: '导航到网页', description: '导航到网页' };
const file: CapabilityChoice = { id: 'middleware:read_file', name: 'read_file' };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('places the circled question mark after the guide label and toggles the guide', async () => {
  render(<FeatureGuide label="使用说明" content={{ purpose: '控制工具可见范围', steps: ['勾选后点击保存'] }} />);
  const trigger = screen.getByRole('button', { name: '使用说明' });
  expect(trigger.firstChild?.textContent).toBe('使用说明');
  expect(trigger.lastChild?.textContent).toBe('?');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.queryByText('这是干嘛的？')).not.toBeInTheDocument();
  await userEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('filters white capability cards by group and toggles the group without changing other groups', async () => {
  function Picker() {
    const [selected, setSelected] = useState([file.id]);
    return <CapabilitySelector title="全局工具开关" options={[browser, file]} selected={selected} onChange={setSelected} />;
  }
  render(<Picker />);
  await userEvent.click(screen.getByRole('button', { name: '选择全局工具开关' }));
  const picker = within(screen.getByRole('dialog', { name: '全局工具开关' }));
  const select = picker.getByRole('combobox', { name: '分组筛选' });
  await userEvent.click(select);
  await userEvent.click(picker.getByRole('option', { name: '浏览器操作（Playwright）' }));
  expect(picker.queryByRole('checkbox', { name: 'read_file' })).not.toBeInTheDocument();
  const checkbox = picker.getByRole('checkbox', { name: '打开网页' });
  expect(checkbox.closest('article')).toHaveClass('bg-white');
  expect(picker.getByText('打开获准的 HTTP(S) 页面并开始观察')).toBeVisible();
  await userEvent.click(picker.getByRole('button', { name: '整组启用' }));
  expect(checkbox).toBeChecked();
  await userEvent.click(picker.getByRole('button', { name: '整组停用' }));
  expect(checkbox).not.toBeChecked();
  await userEvent.click(select);
  await userEvent.click(picker.getByRole('option', { name: '全部分组' }));
  expect(picker.getByRole('checkbox', { name: 'read_file' })).toBeChecked();
});

it('renders required and optional schema properties with a reversible raw schema view', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ definition: {
    name: browser.name, description: '完整的工具说明', parameters: {
      type: 'object', required: ['url'], properties: {
        url: { type: 'string', description: '网页地址' },
        sample: { type: ['string', 'null'], description: '示例字段' },
      },
    },
  } })));
  render(<CapabilityDetails choice={browser} onClose={() => {}} />);
  const table = within(await screen.findByRole('table'));
  expect(table.getByRole('row', { name: /url string 必填 网页地址/ })).toBeVisible();
  expect(table.getByRole('row', { name: /sample string \| null 可选 示例字段/ })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '查看原始 Schema' }));
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(screen.getByText(/"required"/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '返回参数表格' }));
  expect(screen.getByRole('table')).toBeVisible();
});

it('renders nullable anyOf and oneOf branches and deduplicates types', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ definition: {
    name: browser.name, description: '可选参数', parameters: { properties: {
      text: { anyOf: [{ type: 'string' }, { oneOf: [{ type: 'null' }, { type: 'string' }] }] },
      timeout: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    } },
  } })));
  render(<CapabilityDetails choice={browser} onClose={() => {}} />);
  const table = within(await screen.findByRole('table'));
  expect(table.getByRole('row', { name: /text string \| null 可选/ })).toBeVisible();
  expect(table.getByRole('row', { name: /timeout number \| null 可选/ })).toBeVisible();
});

it('formats arrays with typed items, enums, constants and references', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ definition: {
    name: browser.name, description: '复合参数', parameters: { properties: {
      urls: { type: 'array', items: { type: 'string' } },
      mode: { type: 'string', enum: ['headless', 'visible'] },
      enabled: { const: false },
      options: { $ref: '#/$defs/Options' },
    } },
  } })));
  render(<CapabilityDetails choice={browser} onClose={() => {}} />);
  const table = within(await screen.findByRole('table'));
  expect(table.getByRole('row', { name: /urls array<string> 可选/ })).toBeVisible();
  expect(table.getByRole('row', { name: /mode enum\("headless", "visible"\) 可选/ })).toBeVisible();
  expect(table.getByRole('row', { name: /enabled const\(false\) 可选/ })).toBeVisible();
  expect(table.getByRole('row', { name: /options \$ref: #\/\$defs\/Options 可选/ })).toBeVisible();
});

it('falls back to raw JSON for a null parameter schema', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ definition: {
    name: browser.name, description: '外部工具', parameters: null,
  } })));
  render(<CapabilityDetails choice={browser} onClose={() => {}} />);
  expect(await screen.findByText(/参数定义不是对象/)).toBeVisible();
  expect(screen.getByText('null', { exact: true })).toBeVisible();
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
});
