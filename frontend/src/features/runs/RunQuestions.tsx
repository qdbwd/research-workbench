import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { messageOf, send, useResource } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { MCPInputForm, type MCPInputRequest } from './MCPInputForm';

type Question = {
  id: string;
  revision: number;
  status: string;
  kind?: string;
  request: { question: string; options?: string[]; context?: string; requests?: MCPInputRequest[] };
  answer: { kind: string; value: unknown } | null;
};

function QuestionCard({
  question,
  run,
  changed,
  error,
  onError,
}: {
  question: Question;
  run: Run;
  changed: () => void;
  error?: string;
  onError: (id: string, message: string) => void;
}) {
  const [optionIndex, setOptionIndex] = useState<number>();
  const [text, setText] = useState('');
  const options = question.request.options ?? [];
  const option = optionIndex === undefined ? undefined : options[optionIndex];
  const [busy, setBusy] = useState(false);
  const pending = question.status === 'pending';
  const canAnswer =
    pending &&
    !run.cancel_requested &&
    ['running', 'queued', 'waiting_children', 'waiting_input', 'paused', 'interrupted'].includes(
      run.status,
    );
  async function answer(responseKind: string, responseValue: unknown = '') {
    setBusy(true);
    onError(question.id, '');
    try {
      await send(`/api/runs/${run.root_id}/questions/${question.id}/answer`, {
        expected_revision: question.revision,
        kind: responseKind,
        value: responseKind === 'decline' ? '' : responseValue,
      });
      changed();
    } catch (failure) {
      onError(question.id, messageOf(failure));
      changed();
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="min-w-0 space-y-3.5 rounded-2xl border border-[#cde0d8] bg-white p-5 max-md:p-4">
      {canAnswer && <div className="flex flex-wrap items-center justify-between gap-2">
        <StatusPill tone="success">需要你的决定</StatusPill>
        {question.kind !== 'mcp' && options.length > 0 &&
          <span className="text-xs text-muted">可点选 {options.length === 1 ? '1' : '1–' + options.length}，或在下方自由补充</span>}
      </div>}
      <h3 className="m-0 break-words text-sm font-medium leading-relaxed">{question.request.question}</h3>
      {question.request.context && <p className="m-0 break-words text-xs text-muted">{question.request.context}</p>}
      <ErrorBox message={error} />
      {canAnswer && question.kind === 'mcp' ? (
        <MCPInputForm
          requests={question.request.requests ?? []}
          busy={busy}
          paused={run.status === 'paused'}
          submit={answer}
        />
      ) : canAnswer ? (
        <form className="space-y-3.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && (text.trim() || option !== undefined)) {
              void answer(text.trim() ? 'text' : 'option', text.trim() ? text : option);
            }
          }}
        >
          {options.length > 0 && <div className="grid gap-2">
            {options.map((value, index) => {
              const active = optionIndex === index;
              return <Button key={index} type="button" variant="secondary" aria-label={value}
                aria-pressed={active} disabled={busy}
                className={'w-full justify-start! gap-3! rounded-xl! whitespace-normal! px-3.5! py-2.5! text-left text-[13.5px]! ' +
                  (active ? 'border-brand! bg-[#eef5f2]/60!' : 'border-line! bg-white! hover:bg-canvas!')}
                onClick={() => { setOptionIndex(index); setText(''); }}>
                <span aria-hidden="true" className={'inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold ' +
                  (active ? 'border-brand bg-brand text-white' : 'border-line bg-canvas text-control')}>
                  {index + 1}
                </span>
                <span className={'min-w-0 break-words text-ink [overflow-wrap:anywhere] ' + (active ? 'font-medium' : 'font-normal')}>{value}</span>
              </Button>;
            })}
          </div>}
          <label className="m-0 block pt-1">
            <span className="sr-only">你的回答</span>
            <textarea value={text} maxLength={12000} disabled={busy} rows={1}
              className="min-h-0 rounded-xl border-line bg-canvas px-3.5 py-2.5 text-[13px] focus:bg-white"
              placeholder={options.length ? '或输入你的其他想法 / 自定义约束…' : '输入你的回答或补充说明…'}
              onChange={(event) => {
                setText(event.target.value);
                if (event.target.value.trim()) setOptionIndex(undefined);
              }}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="text-xs text-muted">{text.trim() ? '当前回复：自定义自由输入' :
              optionIndex !== undefined ? '当前选择：选项 ' + (optionIndex + 1) : '尚未填写回答'}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button type="button" compact variant="secondary" disabled={busy}
                onClick={() => void answer('decline')}>暂不回答</Button>
              <Button type="submit" compact disabled={busy || (!text.trim() && option === undefined)}>提交回答</Button>
            </div>
          </div>
          <p className="m-0 text-xs text-muted">
            {run.status === 'paused'
              ? '回答会保存，任务保持暂停，仍需明确继续。'
              : '回答后继续原任务；这是补充信息，不是批准执行操作。'}
          </p>
        </form>
      ) : (
        <p className="m-0 break-words text-sm text-control">
          {question.status === 'answered'
            ? question.kind === 'mcp'
              ? '补充信息已保存；是否完成由服务返回结果确认。'
              : `你的回答：${question.answer?.value}`
            : question.status === 'declined'
              ? '你选择了暂不回答。'
              : question.status === 'stale'
                ? '要求已更新，原问题已失效。'
                : '任务已停止，原问题保留供查阅。'}
        </p>
      )}
    </article>
  );
}

/** 问题与答案来自服务端，重新打开会话可恢复；不会将任意新消息当作答案。 */
export function RunQuestions({
  run,
  refreshKey,
  onChanged,
}: {
  run: Run;
  refreshKey: string | number;
  onChanged: () => void;
}) {
  const [version, setVersion] = useState(0);
  // 修订变化会重置卡片草稿，提交错误随问题身份保留到下一次尝试。
  const [errors, setErrors] = useState(new Map<string, string>());
  function setQuestionError(id: string, message: string) {
    setErrors(current => {
      if (!message && !current.has(id)) return current;
      const next = new Map(current);
      if (message) next.set(id, message);
      else next.delete(id);
      return next;
    });
  }
  const questions = useResource<Question[]>(
    run.question_count ? `/api/runs/${run.root_id}/questions` : null,
    `${refreshKey}:${version}`,
  );
  function changed() {
    setVersion((n) => n + 1);
    onChanged();
  }
  if (!questions.data?.length) return <ErrorBox message={questions.error} />;
  return (
    <section className="mb-5 space-y-3">
      <h2 className="m-0 text-[15px] font-semibold">需要你的补充</h2>
      <ErrorBox message={questions.error} />
      {questions.data.map((question) => (
        <QuestionCard key={question.id + ':' + question.revision} question={question} run={run}
          changed={changed} error={errors.get(question.id)} onError={setQuestionError} />
      ))}
    </section>
  );
}
