import { describe, expect, test } from 'vitest';
import { htmlToMdast, mdastToMarkdown } from '../../../core/src/markdown/html-to-mdast.ts';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { convertHtmlToMarkdown } from './html-to-markdown.ts';

const html =
  '<h1>Capture é🧭</h1><p><u>Underlined</u> and <strong>bold</strong>.</p><ul><li>one</li><li>two</li></ul>';
const markdown = mdastToMarkdown(htmlToMdast(html));

describe('brain html-to-markdown uses the editor dialect', () => {
  for (const [name, command] of [
    ['explicit text', 'html-to-markdown > captured.md'],
    ['piped project file', 'cat source.html | html-to-markdown > captured.md'],
    ['redirected project file', 'html-to-markdown < source.html > captured.md'],
    ['genuine Unicode printf', `printf '%s' '${html}' | html-to-markdown > captured.md`],
  ]) {
    test(name, async () => {
      const result = await runBrainCommand({
        store: memoryStore({ 'source.html': html }),
        command: `${command}; cat captured.md`,
        stdin: html,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe(markdown);
      const captured = result.changes?.documents.find(
        (document) => document.path === 'captured.md',
      );
      expect(captured?.text).toBe(markdown);
    });
  }
});

describe('editor converter input limit', () => {
  const limit = 5 * 1024 * 1024;

  test('accepts 5 Mi UTF-16 units even when UTF-8 exceeds the transport cap', () => {
    const input = `<!--${'é'.repeat(limit - 7)}-->`;
    expect(input.length).toBe(limit);
    expect(Buffer.byteLength(input)).toBeGreaterThan(8 * 1024 * 1024);
    const result = convertHtmlToMarkdown(input);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout === `${input}\n`).toBe(true);
  });

  test('rejects extra UTF-16 units with a payload-free converter diagnostic', () => {
    const result = convertHtmlToMarkdown(`<!--${'x'.repeat(limit - 7)}🧭-->`);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(
      'html-to-markdown: HTML exceeds the 5242880 UTF-16-code-unit (5 Mi) converter limit.\n',
    );
  });
});

test('a conversion over the node limit discards earlier writes even if the shell succeeds', async () => {
  const result = await runBrainCommand({
    store: memoryStore({}),
    command: 'echo staged > first.md; html-to-markdown > captured.md 2>/dev/null; true',
    stdin: '<p>'.repeat(16_382),
  });
  expect(result.refusal).toMatchObject({
    code: 'exec-budget-exceeded',
    op: 'html-to-markdown',
    path: '',
  });
  expect(result.changes).toBeUndefined();
  expect(result.exitCode).toBe(1);
});

test('help and usage do not convert input or refuse the call', async () => {
  for (const [args, exitCode] of [
    ['--help', 0],
    ['file.html', 2],
  ] as const) {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `html-to-markdown ${args}`,
      stdin: '<p>'.repeat(16_382),
    });
    expect(result.exitCode).toBe(exitCode);
    expect(result.refusal).toBeUndefined();
    expect(result.stdout + result.stderr).toContain('stdin');
  }
});

test('a large aligned table refuses a pipeline before it can save a prefix', async () => {
  const result = await runBrainCommand({
    store: memoryStore({}),
    command: 'html-to-markdown | head -c 10 > captured.md',
    stdin: `<table><tr><th>${'x'.repeat(20_000)}</th></tr>${'<tr><td>y</td></tr>'.repeat(1000)}</table>`,
  });
  expect(result.refusal).toMatchObject({
    code: 'exec-budget-exceeded',
    detail: expect.stringContaining('Markdown'),
  });
  expect(result.changes).toBeUndefined();
});
