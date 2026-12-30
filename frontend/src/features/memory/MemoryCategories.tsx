import { Select } from '../../shared/ui/Select';
import { useRef, useState } from 'react';
import { send, messageOf } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';

export type MemoryCategory = { id: string; name: string; revision: number; memory_count: number };

export function CategorySelect({
  value,
  onChange,
  categories,
  disabled = false,
  automatic = false,
  className = '',
}: {
  value: string;
  onChange: (value: string) => void;
  categories: MemoryCategory[];
  disabled?: boolean;
  automatic?: boolean;
  className?: string;
}) {
  return (
    <label className={`min-w-0 ${className}`}>
      {automatic ? '展示类别（留空可自动分类）' : '展示类别'}
      <Select className="w-full [&>button]:min-h-8 [&>button]:py-1" value={value}
        disabled={disabled} onValueChange={onChange}>
        <Select.Option value="">{automatic ? '留空 · 自动分类' : '未分类'}</Select.Option>
        {value && !categories.some((row) => row.id === value) && (
          <Select.Option value={value}>原类别已不可用</Select.Option>
        )}
        {categories.map((row) => (
          <Select.Option key={row.id} value={row.id}>
            {row.name}
          </Select.Option>
        ))}
      </Select>
    </label>
  );
}

function CategoryRow({
  row,
  changed,
  remove,
}: {
  row: MemoryCategory;
  changed: () => void;
  remove: () => void;
}) {
  const [name, setName] = useState(row.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="rounded-xl border border-line p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
          await send(
            `/api/memory-categories/${row.id}`,
            { name, expected_revision: row.revision },
            'PATCH',
          );
          changed();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        类别名称
        <input
          aria-label={`类别名称 ${row.name}`}
          value={name}
          maxLength={100}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-xs text-muted">{row.memory_count} 条记忆</span>
        <Button
          type="submit"
          className="button-secondary"
          disabled={busy || !name.trim() || name === row.name}
        >
          保存名称
        </Button>
        <Button type="button" className="button-quiet text-danger" disabled={busy} onClick={remove}>
          删除类别
        </Button>
      </div>
      <ErrorBox message={error} />
    </form>
  );
}

/** 类别管理只改变展示归属；删除确认明确告诉用户正文会保留。 */
export function CategoryManager({
  categories,
  onChanged,
  onClose,
}: {
  categories: MemoryCategory[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState<MemoryCategory | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const categoryInput = useRef<HTMLInputElement>(null);
  function keepCategory() {
    setDeleting(null);
    queueMicrotask(() => opener.current?.focus());
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Dialog title="管理记忆类别" busy={busy} onClose={onClose}>
      {deleting && <section key={deleting.id} role="alert" className="mb-4 rounded-xl border border-danger p-3">
        <strong>删除类别“{deleting.name}”？</strong>
          <p>该类别下的 {deleting.memory_count} 条记忆将移到“未分类”，记忆正文和历史修订保留。</p>
        <div className="flex flex-wrap gap-2">              <Button
                type="button"
                className="button-secondary"
                disabled={busy}
                autoFocus
                onClick={keepCategory}
              >
                保留类别
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    await send(
                      `/api/memory-categories/${deleting.id}`,
                      { expected_revision: deleting.revision },
                      'DELETE',
                    );
                    setDeleting(null);
                    categoryInput.current?.focus();
                    onChanged();
                  } catch (failure) {
                    setError(messageOf(failure));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                删除类别并保留记忆
              </Button>
</div>
      </section>}
      <p className="text-sm text-muted">
        类别用来整理记忆。改名或删除类别不会改变记忆内容、生效状态或适用范围。
      </p>
      <form
        className="mb-5 rounded-xl bg-canvas p-4"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          try {
            await send('/api/memory-categories', { name });
            setName('');
            onChanged();
          } catch (failure) {
            setError(messageOf(failure));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          新类别名称
          <input ref={categoryInput}
            value={name}
            maxLength={100}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <Button disabled={busy || !name.trim()}>新增类别</Button>
      </form>
      <ErrorBox message={error} />
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        {categories.map((row) => (
          <CategoryRow
            key={`${row.id}:${row.revision}`}
            row={row}
            changed={onChanged}
            remove={() => {
              opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              setDeleting(row);
              setError('');
            }}
          />
        ))}
      </div>

    </Dialog>
  );
}
