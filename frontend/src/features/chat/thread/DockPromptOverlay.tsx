import { useState } from 'react';
import { messageOf, send } from '../../../shared/api/api';
import { Button } from '../../../shared/ui/Button';
import { MCPInputForm } from '../../runs/MCPInputForm';
import type { ThreadApproval, ThreadQuestion } from './threadStore';

const panel = 'min-w-0 space-y-2.5 rounded-2xl border bg-white px-[15px] py-[13px] shadow-[0_6px_22px_rgba(15,23,42,0.06)]';

export function DockQuestion({ question, resolved, paused }: {
  question: ThreadQuestion; resolved: () => void; paused: boolean;
}) {
  const [selection, choose] = useState<number | 'custom'>();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options = question.request.options ?? [];
  const value = selection === 'custom' ? text.trim() : selection === undefined ? '' : options[selection];
  const choice = (selected: boolean) =>
    'flex w-full min-w-0 items-center gap-2 rounded-[9px] border px-2.5 py-[7px] text-left text-[12.5px] ' +
    (selected ? 'border-brand bg-[#eef5f2] text-brand' : 'border-line bg-white text-ink hover:bg-canvas');
  async function answer(kind: string, value: unknown) {
    setBusy(true);
    setError('');
    try {
      await send(`/api/runs/${question.root_id ?? question.run_id}/questions/${question.id}/answer`,
        { expected_revision: question.revision, kind, value });
      resolved();
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }
  return <section role="region" aria-label="待确认问题" className={panel + ' border-[#cde0d8]'}>
    <div className="flex items-start justify-between gap-2">
      <h2 className="m-0 min-w-0 text-[13px] font-semibold [overflow-wrap:anywhere]">{question.request.question}</h2>
      <span className="shrink-0 rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand">待确认</span>
    </div>
    {question.request.context && <p className="m-0 text-[12.5px] text-control [overflow-wrap:anywhere]">{question.request.context}</p>}
    {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
    {question.kind === 'mcp' ? <MCPInputForm requests={question.request.requests ?? []} busy={busy} paused={paused} submit={answer} />
      : <form className="grid gap-1.5" onSubmit={(event) => { event.preventDefault(); if (value && !busy) void answer(selection === 'custom' ? 'text' : 'option', value); }}>
        {options.map((option, index) => <button key={index} type="button" aria-pressed={selection === index}
          className={choice(selection === index) + ' cursor-pointer'} onClick={() => choose(index)} disabled={busy}>
          <span>{index + 1}.</span><span>{option}</span>
        </button>)}
        <label className={choice(selection === 'custom') + ' m-0 cursor-text flex-row font-normal'}>
          {options.length > 0 && <span className="shrink-0" aria-hidden="true">{options.length + 1}.</span>}
          <input className="w-auto min-w-0 flex-1 border-0 bg-transparent p-0 text-[12.5px] focus:outline-none" aria-label="自定义回答"
            placeholder={options.length ? '其他：直接输入你的具体要求…' : '输入你的回答…'} value={text} maxLength={12000} disabled={busy}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }}
            onFocus={() => choose('custom')} onChange={(event) => { setText(event.target.value); choose('custom'); }} />
        </label>
        <div className="mt-1.5 flex justify-end gap-2">
          <Button type="button" compact variant="secondary" disabled={busy} onClick={() => void answer('decline', '')}>暂不回答</Button>
          <Button type="submit" compact disabled={busy || !value}>提交确认</Button>
        </div>
      </form>}
  </section>;
}

export function DockApproval({ approval, resolved }: { approval: ThreadApproval; resolved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function decide(approve: boolean) {
    setBusy(true);
    setError('');
    try {
      const root = approval.root_id ?? approval.run_id;
      if (approval.protocol === 'mcp') {
        await send(`/api/runs/${root}/mcp/${approval.id}/decision`, { expected_hash: approval.fingerprint, approve });
      } else {
        await send(`/api/runs/${root}/approvals/${approval.id}/decision`,
          { expected_fingerprint: approval.fingerprint, approve, scope: 'once', match: 'exact' });
      }
      resolved();
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }
  const command = approval.tool_name === 'execute' ? approval.arguments.command : JSON.stringify(approval.arguments, null, 2);
  return <section role="region" aria-label="待批准操作" className={panel + ' border-[#eed7ab]'}>
    <div className="flex items-start justify-between gap-2">
      <h2 className="m-0 text-[13px] font-semibold">{approval.tool_name === 'execute' ? '执行工作区命令' : approval.tool_name}</h2>
      <span className="shrink-0 rounded-full border border-[#eed7ab] bg-[#fef8ec] px-2 py-0.5 text-[11px] font-medium text-[#8a5a18]">等待批准</span>
    </div>
    <p className="m-0 text-[12.5px] text-control [overflow-wrap:anywhere]">
      {approval.cwd ? '工作目录：' + approval.cwd : approval.description || '此操作需要你确认。'}
    </p>
    <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-canvas px-2.5 py-2 text-xs [overflow-wrap:anywhere]">{String(command ?? '')}</pre>
    {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
    <div className="flex justify-end gap-2">
      <Button type="button" compact variant="secondary" disabled={busy} onClick={() => void decide(false)}>拒绝</Button>
      <Button type="button" compact disabled={busy} onClick={() => void decide(true)}>批准执行</Button>
    </div>
  </section>;
}
