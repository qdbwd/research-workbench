import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AssetDeletionDialog } from './AssetDeletion';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(['正常', '受阻', '出错'])('标准删除确认框在%s态按需重新核对且只提交最新版本', async (state) => {
  let revision = 0;
  const requests = vi.fn(async (_url: string, options?: RequestInit) => {
    if (options?.method === 'POST') return Response.json({});
    revision++;
    if (state === '出错' && revision === 1) return Response.json({ detail: '获取失败' }, { status: 409 });
    const blocked = state === '受阻' && revision === 1;
    return Response.json({ version: String(revision), eligible: !blocked, blockers: blocked ? ['材料正在使用'] : [],
      reasons: [], counts: { delete: 2, keep: 0 } });
  });
  vi.stubGlobal('fetch', requests);
  const close = vi.fn();
  render(<AssetDeletionDialog kind="source" identity="old" title="笔记" onClose={close} />);
  expect(screen.getByRole('dialog', { name: '删除材料' }).tagName).toBe('DIALOG');
  const confirm = screen.getByText('确认删除材料');
  expect(confirm).toHaveClass('button-danger');
  if (state !== '正常') {
    const retry = await screen.findByText('重新核对');
    expect(confirm).toBeDisabled();
    fireEvent.click(retry);
  }
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(screen.queryByText('重新核对')).toBeNull();
  expect(screen.getByText(/可在「系统与维护」中重试/)).toBeVisible();
  expect(requests.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  fireEvent.click(confirm);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(requests.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify({ expected_version: state === '正常' ? '1' : '2' }));
});
