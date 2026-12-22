import { useEffect, useRef, useState } from 'react';
import { api, messageOf } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import { bytes } from '../sources/assets';
import type { Attempt, RunDetail } from './experimentApi';
import {
  failures,
  modeName,
  profileName,
  stages,
  useCatalog,
  type LogChunk,
} from './runtimeContract';
export const runtimeCode =
  'm-0 max-h-[280px] min-w-0 overflow-auto rounded-[10px] border border-line bg-canvas px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre';
export function RunMeta({ run: r, brief = false }: { run: Attempt; brief?: boolean }) {
  const c = useCatalog();
  const parts = [
    profileName(c, r.runtime_profile),
    !brief && modeName(r.verifier_mode),
    r.queue_position != null && '排队第 ' + r.queue_position + ' 位',
    r.execution_stage && stages[r.execution_stage],
    !brief &&
      r.runtime_image_digest &&
      '环境指纹 ' + r.runtime_image_digest.replace(/^sha256:/, '').slice(0, 12),
  ];
  return <span className="text-xs text-muted">{parts.filter(Boolean).join(' · ')}</span>;
}
export function FailureCard({ run: r }: { run: Attempt }) {
  if (!r.failure_category) return null;
  return (
    <div className="rounded-xl border border-[#ebc9c6] bg-[#fcf4f3] p-3 text-danger" role="alert">
      <span>故障归因：</span>
      <strong>{failures[r.failure_category] ?? '执行异常'}</strong>
      {r.failure_hint && <p className="m-0 mt-1">{r.failure_hint}</p>}
    </div>
  );
}
export function CodeFiles({ run: r }: { run: RunDetail }) {
  const [file, select] = useState('');
  const helper = r.helper_files?.find((x) => x.path === file);
  return (
    <div className="grid min-w-0 gap-2">
      {!!r.helper_files?.length && (
        <div className="flex flex-wrap gap-1.5" aria-label="只读代码文件">
          {[
            { path: 'experiment.py', key: '' },
            ...r.helper_files.map((x) => ({ path: x.path, key: x.path })),
          ].map((x) => (
            <Button
              type="button"
              compact
              variant={file === x.key ? 'primary' : 'secondary'}
              aria-pressed={file === x.key}
              key={x.key}
              onClick={() => select(x.key)}
            >
              {x.path}
            </Button>
          ))}
        </div>
      )}
      {helper && (
        <small>
          {bytes(helper.size_bytes)} · 文件指纹 {helper.sha256.slice(0, 12)}
        </small>
      )}
      <pre className={runtimeCode}>{helper?.content ?? r.experiment_script ?? '未保存脚本'}</pre>
    </div>
  );
}
export const isLive = (r: Attempt) =>
  ['running', 'dispatched', 'approved', 'cancel_requested'].includes(r.status);
export const isLog = (name: string) =>
  ['stdout.log', 'stderr.log', 'stage1.log', 'stage2.log'].includes(name);
type Channel = LogChunk['stage'];
function Stream({
  url,
  id,
  stage,
  live,
  paused,
}: {
  url: string;
  id: string;
  stage: Channel;
  live: boolean;
  paused: boolean;
}) {
  const [retry, again] = useState(0),
    [visible, show] = useState(document.visibilityState !== 'hidden');
  const [content, setContent] = useState(''),
    [truncated, setTruncated] = useState(false),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const cursor = useRef(0),
    buffer = useRef(''),
    done = useRef(false);
  useEffect(() => {
    const changed = () => show(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => {
    if (paused || !visible || done.current) return;
    const c = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const offset = cursor.current;
        const chunk = await api<LogChunk>(
          url + '/logs?' + new URLSearchParams({ stage, offset: String(offset), limit: '65536' }),
          { signal: c.signal },
        );
        if (c.signal.aborted) return;
        if (
          chunk.experiment_id !== id ||
          chunk.stage !== stage ||
          chunk.offset !== offset ||
          !Number.isSafeInteger(chunk.next_offset) ||
          chunk.next_offset < offset
        )
          throw new Error('日志位置已变化，请重新选择阶段。');
        const combined = buffer.current + chunk.text;
        if (chunk.truncated || combined.length > 262144) setTruncated(true);
        buffer.current = combined.slice(-262144);
        setContent(buffer.current);
        cursor.current = chunk.next_offset;
        setLoading(false);
        setError('');
        const more = chunk.next_offset > offset && chunk.next_offset < chunk.total_bytes;
        // Stream 按轮次及阶段重新挂载；当前流已读完时，前台恢复也不重复读取。
        if (chunk.eof && !more) {
          done.current = true;
          return;
        }
        if (more || live) timer = window.setTimeout(() => void read(), more ? 0 : 1800);
      } catch (e) {
        if (!c.signal.aborted) {
          setLoading(false);
          setError(messageOf(e));
        }
      }
    }
    void read();
    return () => {
      c.abort();
      window.clearTimeout(timer);
    };
  }, [url, id, stage, live, paused, visible, retry]);
  return (
    <>
      {truncated && <span role="status">日志较长，部分内容已截断。</span>}
      {error && (
        <div role="alert">
          {error}{' '}
          <Button compact variant="secondary" onClick={() => again((v) => v + 1)}>
            重试读取日志
          </Button>
        </div>
      )}
      <pre className={runtimeCode}>{content || (loading ? '正在读取日志…' : '尚无日志输出。')}</pre>
    </>
  );
}
export function RunLogs({ url, run: r }: { url: string; run: RunDetail }) {
  const [stage, change] = useState<Channel>('all');
  const [pausedKey, setPausedKey] = useState<string | null>(null);
  const streamKey = url + ':' + stage;
  const live = isLive(r),
    paused = live && pausedKey === streamKey,
    archived = r.artifacts.filter((a) => isLog(a.name));
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="mb-0 flex flex-row flex-wrap items-center gap-2">
          日志阶段
          <Select aria-label="日志阶段" value={stage} onValueChange={(v) => {
            if (v !== stage) setPausedKey(null);
            change(v as Channel);
          }}>
            <Select.Option value="all">全部阶段</Select.Option>
            <Select.Option value="stage1">阶段 1 · 候选脚本</Select.Option>
            <Select.Option value="stage2">阶段 2 · 评测裁判</Select.Option>
          </Select>
        </label>
        {live && (
          <Button compact variant="secondary" onClick={() => setPausedKey(paused ? null : streamKey)}>
            {paused ? '继续自动刷新' : '暂停自动刷新'}
          </Button>
        )}
      </div>
      <Stream key={streamKey} url={url} id={r.id} live={live} stage={stage} paused={paused} />
      {!live &&
        archived.map((a) => (
          <a key={a.name} href={url + '/artifacts/' + encodeURIComponent(a.name)} download={a.name}>
            下载完整 {a.name}
          </a>
        ))}
      {!live && r.stderr_preview && (
        <div>
          错误输出<pre className={runtimeCode}>{r.stderr_preview}</pre>
        </div>
      )}
    </div>
  );
}
