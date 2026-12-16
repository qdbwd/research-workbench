import { expect, it } from 'vitest';
import { stripMarkdownSummary as strip } from './stripMarkdownSummary';

it('keeps link labels when a list excerpt ends mid-URL and omits code-only excerpts', () => {
  expect(strip('## 参见 [全文](/sources/abc) 和 [附录](/sources/uuid…')).toBe('参见 全文 和 附录');
  expect(strip('~~~js\nconst x = 1;\n~~~')).toBe('');
  expect(strip('  ')).toBe('');
});

it('preserves prose and labels in mixed GFM, including truncated fences', () => {
  const summary = strip(
    [
      '## 部署报告',
      '> **阶段** _一_：~~已撤销~~',
      '- [x] [进展](https://example.org/doc(v2))',
      '1. ![趋势](plot.png)',
      '| 节点 | `cache_key` |',
      '|:---|---:|',
      '| *主库* | __正常__ |',
      '---',
      '```python',
      'secret = 123',
      '```',
      '正文 snake_case 与 2 * 3',
      '~~~sql',
      'select 1',
    ].join('\n'),
  );
  expect(summary).toBe(
    '部署报告 阶段 一：已撤销 进展 趋势 节点 · cache_key 主库 · 正常 正文 snake_case 与 2 * 3',
  );
  expect(summary).not.toMatch(/---|!\[|~~|##/);
});
