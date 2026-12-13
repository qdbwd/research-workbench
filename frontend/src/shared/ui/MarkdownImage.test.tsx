import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Markdown } from './components';

afterEach(cleanup);

it('loads public images privately and offers the original on error', () => {
  const src = 'https://example.org/fig.png';
  const { rerender } = render(<Markdown text={'![图](' + src + ')'} />);
  const image = screen.getByRole('img');
  expect(image).toHaveAttribute('loading', 'lazy');
  expect(image).toHaveAttribute('decoding', 'async');
  expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
  fireEvent.error(image);
  expect(screen.queryByRole('img')).toBeNull();
  const link = screen.getByRole('link', { name: /图片：图/ });
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noreferrer noopener');
  expect(link).toHaveAttribute('href', src);
  rerender(<Markdown text="![新](https://example.org/new.png)" />);
  const nextImage = screen.getByRole('img');
  expect(nextImage).toHaveAttribute('alt', '新');
  fireEvent.load(nextImage);
  rerender(<Markdown text={'![图](' + src + ')'} />);
  expect(screen.getByRole('img')).toHaveAttribute('src', src);
});

it.each([
  'javascript:alert(1)',
  'data:image/png,abc',
  '/private',
  '//example.org/a',
  'http://127.1/a',
  'http://[::1]/',
  'http://[::ffff:127.0.0.1]/a',
  'http://localhost/a',
  'http://localhost../a',
  'http://foo.localdomain/a',
  'http://localhost.localdomain/a',
])('blocks %s', src => {
  const { container } = render(<Markdown text={'![图](' + src + ')'} />);
  expect(container.querySelector('img,a')).toBeNull();
  expect(container).toHaveTextContent('[图片：图]');
});

it('preserves bare URLs inside 4+ backtick and tilde fenced code blocks', () => {
  const md = [
    '````markdown',
    '```',
    'https://example.org/inside-4ticks',
    '```',
    '````',
    '',
    '~~~~',
    'https://example.org/inside-4tildes',
    '~~~~',
    '',
    '外部 https://example.org/outside中文',
  ].join('\n');
  const { container } = render(<Markdown text={md} />);
  const codes = Array.from(container.querySelectorAll('pre code')).map(el => el.textContent ?? '');
  expect(codes[0]).toContain('https://example.org/inside-4ticks');
  expect(codes[0]).not.toContain('<https://example.org/inside-4ticks>');
  expect(codes[1]).toContain('https://example.org/inside-4tildes');
  expect(codes[1]).not.toContain('<https://example.org/inside-4tildes>');
  const link = screen.getByRole('link', { name: 'https://example.org/outside' });
  expect(link).toHaveAttribute('href', 'https://example.org/outside');
});
