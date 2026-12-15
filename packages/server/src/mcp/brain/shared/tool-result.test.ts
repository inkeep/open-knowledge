import { expect, test } from 'vitest';
import { currentNamesAnswer } from './previous-names.ts';
import { toolResult } from './tool-result.ts';

const stdout = `${Array.from({ length: 16_500 }, (_, index) => String(index + 1)).join('\n')}\n`;

const read = {
  stdout,
  stderr: '',
  exitCode: 0,
  cwd: '/brain',
  wrote: [],
  unchanged: [],
};

test('a 90 KB read puts its output in the text block once, as readable text', () => {
  const result = toolResult(read);
  const text = result.content[0]?.text ?? '';
  expect(Buffer.byteLength(stdout)).toBeGreaterThan(85_000);
  expect(text.endsWith(`stdout:\n${stdout}`)).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(stdout) + 200);
  expect(text).not.toContain('\\n');
});

test('the text block opens with the other fields as JSON and leaves structured content whole', () => {
  const result = toolResult(read);
  const text = result.content[0]?.text ?? '';
  const { stdout: _, ...rest } = read;
  expect(JSON.parse(text.slice(0, text.indexOf('\n\n')))).toEqual(rest);
  expect(result.structuredContent).toEqual(read);
});

test('a result with no output keeps the plain JSON text block', () => {
  const quiet = { ...read, stdout: '' };
  expect(toolResult(quiet).content[0]?.text).toBe(JSON.stringify(quiet));
});

test("an older host's projectSkills field is no longer renamed, and its answer keeps the raw output", () => {
  const answer = toolResult({ ...read, projectSkills: { skills: [] } });
  const text = (currentNamesAnswer(answer) as typeof answer).content[0]?.text ?? '';
  expect(JSON.parse(text.slice(0, text.indexOf('\n\n')))).not.toHaveProperty('brainSkills');
  expect(text).toContain('projectSkills');
  expect(text.endsWith(`stdout:\n${stdout}`)).toBe(true);
});
