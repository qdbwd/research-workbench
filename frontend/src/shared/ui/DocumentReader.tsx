import { Button } from './Button';
import { useEffect, useRef, useState } from 'react';
import { Markdown, type OpenMarkdownFile } from './components';

/** 文档预览保留完整正文；源码模式按真实换行定位，不把检索片段当作全文。 */
export function DocumentReader({
  text,
  markdown = false,
  line, endLine, onOpenFile,
}: {
  onOpenFile?: OpenMarkdownFile;
  text: string;
  markdown?: boolean;
  line?: number;
  endLine?: number;
}) {
  // A new anchor reopens source mode, while the user's manual toggle applies to this position.
  const position = JSON.stringify([markdown, line, endLine]);
  const [choice, choose] = useState<{position:string; source:boolean}>();
  const source = choice?.position === position ? choice.source : !markdown || Boolean(line);
  const setSource = (next:boolean) => choose({position, source:next});
  const rows=text.split('\n');
  const target=line && Math.min(line,rows.length);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (target && source)
      root.current?.querySelector(`[data-line="${target}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [target, line, endLine, source, text]);
  return (
    <div ref={root} className="document-reader min-w-0">
      {line && line>rows.length ? <p role="status" className="banner-warn">目标行号（第 {line} 行）超出当前文件长度（{rows.length} 行），已定位至文件末尾，文件内容可能已变动。</p> : null}
      {markdown && (
        <div className="reader-toolbar mb-4.5 flex items-center gap-3">
          <Button
            className="secondary button-secondary small text-xs"
            type="button"
            onClick={() => setSource(!source)}
          >
            {source ? '预览文档' : '查看源文本'}
          </Button>
        </div>
      )}
      {source ? (
        <pre className="document-code">
          <code>
            {rows.map((value, index) => (
              <span
                id={`L${index + 1}`}
                data-line={index + 1}
                className={target && index + 1 >= target && index + 1 <= (endLine ?? line!) ? 'focused-line' : ''}
                key={index}
              >
                <a
                  href={`#L${index + 1}`}
                  className="line-number"
                  aria-label={`第 ${index + 1} 行`}
                >
                  {index + 1}
                </a>
                <span>{value || '\n'}</span>
              </span>
            ))}
          </code>
        </pre>
      ) : (
        <Markdown text={text} onOpenFile={onOpenFile} />
      )}
    </div>
  );
}
