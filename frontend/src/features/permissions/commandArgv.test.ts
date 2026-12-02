import { expect, test } from 'vitest';
import { parseCommandArgv } from './commandArgv';

test.each(['[', '["git",]', '["git",1]', '[]', '["","status"]'])('reports malformed or invalid JSON arguments in Chinese for %s', input => {
  expect(() => parseCommandArgv(input)).toThrow('JSON 命令参数必须是非空字符串数组。');
});

test('preserves explicit empty arguments in valid JSON and shell quoting', () => {
  expect(parseCommandArgv('["git", "", "a b"]')).toEqual(['git', '', 'a b']);
  expect(parseCommandArgv('git "" "a b"')).toEqual(['git', '', 'a b']);
});
