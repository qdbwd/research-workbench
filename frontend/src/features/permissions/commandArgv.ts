/** 仅按 POSIX 引号规则切分 argv。命令规则从这里得到字符串，不启动 shell。 */
export function parseCommandArgv(input: string): string[] {
  const source = input;
  if (source.trimStart().startsWith('[')) {
    const error = 'JSON 命令参数必须是非空字符串数组。';
    let args: unknown;
    try {
      args = JSON.parse(source);
    } catch {
      throw new Error(error);
    }
    if (Array.isArray(args) && args.length && args.every(item => typeof item === 'string') && args[0]) {
      return args as string[];
    }
    throw new Error(error);
  }

  const args: string[] = [];
  let word = '';
  let started = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\' && quote !== "'") {
      const next = source[index + 1];
      if (next === undefined) throw new Error('命令末尾的转义缺少字符。');
      if (quote === '"' && !['"', '\\', '$', '\u0060', '\n'].includes(next)) {
        word += char;
      } else {
        index += 1;
        if (next !== '\n') {
          word += next;
          started = true;
        }
      }
    } else if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(word);
      word = '';
      started = false;
    } else {
      if ('|;&<>'.includes(char)) throw new Error('每条规则填写一个命令。作为参数的运算符需要加引号。');
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error('命令中的引号没有闭合。');
  if (started) args.push(word);
  if (!args[0]) throw new Error('请填写命令。');
  return args;
}
