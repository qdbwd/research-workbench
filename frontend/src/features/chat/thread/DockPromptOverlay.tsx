import { FOCUS_LABELS } from '../../../shared/types/search';
import { useRef, useState } from 'react';
import { messageOf, send } from '../../../shared/api/api';
import { toolLabel } from '../../../shared/toolLabels';
import { Button } from '../../../shared/ui/Button';
import { MCPInputForm } from '../../runs/MCPInputForm';
import type { ThreadApproval, ThreadQuestion } from './threadStore';

const panel = 'min-w-0 space-y-2.5 rounded-2xl border bg-white px-[15px] py-[13px] shadow-[0_6px_22px_rgba(15,23,42,0.06)]';

export function DockQuestion({ question, resolved, paused, generation }: {
  generation?: number;
  question: ThreadQuestion; resolved: () => void; paused: boolean;
}) {
  const [selection, choose] = useState<number | 'custom' | undefined>(question.kind === 'search_plan' ? 0 : undefined);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const plan = question.kind === 'search_plan';
  const retry = useRef<{ content: string; key: string; generation: number } | null>(null);
  const options = question.request.options ?? [];
  const selectedOption = typeof selection === 'number' ? options[selection] : undefined;
  const value = selection === 'custom' ? text.trim() : selectedOption ?? '';
  const choice = (selected: boolean) =>
    'flex w-full min-w-0 items-center gap-2 rounded-[9px] border px-2.5 py-[7px] text-left text-[12.5px] ' +
    (selected ? 'border-brand bg-[#eef5f2] text-brand' : 'border-line bg-white text-ink hover:bg-canvas');
  async function answer(kind: string, value: unknown) {
    setBusy(true);
    setError('');
    try {
      const root = '/api/runs/' + (question.root_id ?? question.run_id);
      if (plan && kind === 'decline') await send(root + '/cancel', {});
      else if (plan && kind === 'text') {
        if (generation === undefined) throw new Error('任务状态尚未同步，请刷新会话。');
        const content = text.trim();
        if (retry.current?.content !== content || retry.current.generation !== generation)
          retry.current = { content, generation, key: crypto.randomUUID() };
        await send(root + '/steer', { request_key: retry.current.key, expected_generation: generation, content, resume: false });
      } else await send(root + '/questions/' + question.id + '/answer',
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
    {plan && <div className="flex flex-wrap gap-2 text-[11px] text-brand">
      <span className="rounded-full bg-[#eef5f2] px-2 py-1">{FOCUS_LABELS[question.request.focus ?? 'general'] ?? FOCUS_LABELS.general}</span>
      <span className="rounded-full bg-canvas px-2 py-1">最多精读 {question.request.max_read_pages} 页 · 临时快照 {question.request.ttl_hours} 小时后自动清理</span>
    </div>}
    {question.request.context && <p className="m-0 whitespace-pre-line text-[12.5px] text-control [overflow-wrap:anywhere]">{question.request.context}</p>}
    {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
    {question.kind === 'mcp' ? <MCPInputForm requests={question.request.requests ?? []} busy={busy} paused={paused} submit={answer} />
      : <form className="grid gap-1.5" onSubmit={(event) => { event.preventDefault(); if (value && !busy) void answer(selection === 'custom' ? 'text' : 'option', value); }}>
        {options.map((option, index) => <button key={index} type="button" aria-pressed={selection === index}
          className={choice(selection === index) + ' cursor-pointer'} onClick={() => choose(index)} disabled={busy}>
          <span>{index + 1}.</span><span>{plan && option === 'approve' ? '确认并开始搜索' : plan && option === 'fallback_light' ? '改为普通轻搜索（放弃本次深度搜索计划，快速回答）' : option}</span>
        </button>)}
        <label className={choice(selection === 'custom') + ' m-0 cursor-text flex-row font-normal'}>
          {options.length > 0 && <span className="shrink-0" aria-hidden="true">{options.length + 1}.</span>}
          <input className="w-auto min-w-0 flex-1 border-0 bg-transparent p-0 text-[12.5px] focus:outline-none" aria-label={plan ? '自定义微调要求' : '自定义回答'}
            placeholder={plan ? '其他：直接输入你的微调要求（如：去掉第 3 项，只查近 1 年官方文档）…' : options.length ? '其他：直接输入你的具体要求…' : '输入你的回答…'} value={text} maxLength={12000} disabled={busy}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
            }}
            onFocus={() => choose('custom')} onChange={(event) => { setText(event.target.value); choose('custom'); }} />
        </label>
        <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2">
          {plan && <span className="mr-auto text-[11.5px] text-muted">{selectedOption === 'approve' ? '提交后立即按上方计划开始多源并发搜索' : selectedOption === 'fallback_light' ? '提交后本轮深度搜索计划失效，将用常规轻搜索快速回答' : '提交后将按你的微调要求直接开始深度搜索'}</span>}
          <Button type="button" compact variant="secondary" disabled={busy} onClick={() => void answer('decline', '')}>{plan ? '取消深搜' : '暂不回答'}</Button>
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
  const command = approval.protocol !== 'mcp' && approval.tool_name === 'execute'
    ? approval.arguments.command
    : JSON.stringify(approval.arguments, null, 2);
  const title = approval.protocol === 'mcp'
    ? (approval.tool_name?.trim() ? `外部工具：${approval.tool_name.trim()}` : '调用外部工具')
    : toolLabel(approval.tool_name);
  return <section role="region" aria-label="待批准操作" className={panel + ' border-[#eed7ab]'}>
    <div className="flex items-start justify-between gap-2">
      <h2 className="m-0 min-w-0 text-[13px] font-semibold [overflow-wrap:anywhere]">{title}</h2>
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
