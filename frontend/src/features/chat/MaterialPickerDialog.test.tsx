import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MaterialPickerDialog } from './MaterialPickerDialog';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('F1: the chat picker accepts Office files and selects the imported workbook in place', async () => {
  const file = new File(['sample'], '季度明细.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const onApply = vi.fn();
  const upload = vi.fn();
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    upload(url, options.method, (options.body as FormData).get('file'));
    return Response.json(
      { id: 'book', title: file.name, kind: 'file', origin: null, body_format: 'markdown' },
      { status: 201 },
    );
  });
  render(
    <MemoryRouter initialEntries={['/chat/current']}>
      <MaterialPickerDialog
        conversationId="current"
        materials={[]}
        initialSelected={[]}
        composerReady
        busy={false}
        onApply={onApply}
        onClose={vi.fn()}
      />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: '导入材料' }));
  const input = screen.getByLabelText('选择本地材料文件');
  expect(input).toHaveAttribute('accept', '.md,.txt,.pdf,.docx,.pptx,.xlsx');
  expect(screen.getByText('Markdown / TXT / PDF / Word / PPT / Excel · 最大 10 MiB')).toBeVisible();
  await userEvent.upload(input, file);
  expect(await screen.findByRole('checkbox', { name: /季度明细\.xlsx/ })).toBeChecked();
  expect(upload).toHaveBeenCalledExactlyOnceWith('/api/sources/upload?conversation_id=current', 'POST', file);
  await userEvent.click(screen.getByRole('button', { name: '确定（1）' }));
  expect(onApply).toHaveBeenCalledExactlyOnceWith(['book']);
});

it('clears the file input value so the user can retry uploading the same filename after an error', async () => {
  const bad = new File(['bad'], '重传表格.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const fixed = new File(['ok'], '重传表格.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  let attempts = 0;
  vi.stubGlobal('fetch', async () => {
    attempts += 1;
    if (attempts === 1) {
      return Response.json({ detail: '工作簿已损坏' }, { status: 422 });
    }
    return Response.json(
      { id: 'book-retry', title: '重传表格.xlsx', kind: 'file', origin: null, body_format: 'markdown' },
      { status: 201 },
    );
  });
  render(
    <MemoryRouter initialEntries={['/chat/current']}>
      <MaterialPickerDialog
        conversationId="current"
        materials={[]}
        initialSelected={[]}
        composerReady
        busy={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: '导入材料' }));
  const input = screen.getByLabelText('选择本地材料文件') as HTMLInputElement;
  await userEvent.upload(input, bad);
  expect(await screen.findByText('工作簿已损坏')).toBeVisible();
  expect(input.value).toBe('');
  await userEvent.upload(input, fixed);
  expect(await screen.findByRole('checkbox', { name: /重传表格\.xlsx/ })).toBeChecked();
  expect(attempts).toBe(2);
});
