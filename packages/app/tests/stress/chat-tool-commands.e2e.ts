import { expect } from './_helpers';
import type { ScriptedStep } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

interface CommandRow {
  readonly command: string;
  readonly lines: readonly string[];
  readonly continued?: number;
  readonly hidden?: boolean;
}

const LONG_ECHO = `echo ${'a'.repeat(72)}`;

const COMMAND_ROWS: readonly CommandRow[] = [
  {
    command:
      'ps -p 51625 -o pid,command 2>/dev/null | tail -n +1; echo "----curl----"; curl -s -o /dev/null -w "%{http_code}\\n" --max-time 5 http://localhost:5173/ 2>&1 || echo "curl failed"',
    lines: [
      'ps -p 51625 -o pid,command 2>/dev/null | tail -n +1;',
      'echo "----curl----";',
      'curl -s -o /dev/null -w "%{http_code}\\n" --max-time 5 http://localhost:5173/ 2>&1 ||',
      'echo "curl failed"',
    ],
  },
  { command: 'echo "a; b && c || d | e"', lines: ['echo "a; b && c || d | e"'] },
  { command: "echo 'a; b && c'", lines: ["echo 'a; b && c'"] },
  { command: 'echo "$(ls; pwd)"', lines: ['echo "$(ls; pwd)"'] },
  { command: 'x=$(a && b); echo done', lines: ['x=$(a && b);', 'echo done'] },
  { command: 'echo `date`; ls && pwd', lines: ['echo `date`;', 'ls &&', 'pwd'] },
  { command: 'echo `a; b`; c', lines: ['echo `a; b`;', 'c'] },
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template placeholder
  { command: 'x=${y:-a;b}; z', lines: ['x=${y:-a;b};', 'z'] },
  { command: "echo 'C:\\'; ls", lines: ["echo 'C:\\';", 'ls'] },
  { command: 'echo a\\; b', lines: ['echo a\\; b'] },
  { command: 'one && two', lines: ['one &&', 'two'] },
  { command: 'one || two', lines: ['one ||', 'two'] },
  { command: 'one; two', lines: ['one;', 'two'] },
  { command: 'first\nsecond', lines: ['first', 'second'] },
  {
    command: "python3 - <<'EOF'\nfor x in y:\n    print(x); done()\nEOF",
    lines: ["python3 - <<'EOF'", 'for x in y:', '    print(x); done()', 'EOF'],
  },
  { command: 'cd repo && make\nmake test', lines: ['cd repo && make', 'make test'] },
  { command: 'one && two\n', lines: ['one &&', 'two'] },
  { command: "ls # it's fine; rm -rf ~", lines: ["ls # it's fine; rm -rf ~"] },
  { command: 'make; # build it && ship', lines: ['make;', '# build it && ship'] },
  { command: 'echo a#b; ls', lines: ['echo a#b;', 'ls'] },
  { command: 'ls | wc -l', lines: ['ls | wc -l'] },
  { command: `${LONG_ECHO} | wc -l`, lines: [`${LONG_ECHO} |`, 'wc -l'], continued: 1 },
  { command: 'first\n  second', lines: ['first', '  second'] },
  { command: 'a;\u00a0b; c\ufeff', lines: ['a;', '\u00a0b;', 'c⟨U+FEFF⟩'], hidden: true },
  {
    command: 'echo safe\u202e; rm -rf ~',
    lines: ['echo safe⟨U+202E⟩;', 'rm -rf ~'],
    hidden: true,
  },
  { command: 'rm\u200b -rf', lines: ['rm⟨U+200B⟩ -rf'], hidden: true },
  { command: 'ls\r', lines: ['ls⟨U+000D⟩'], hidden: true },
  { command: 'a\u2028b', lines: ['a⟨U+2028⟩b'], hidden: true },
  { command: 'tag\u{e0041}', lines: ['tag⟨U+E0041⟩'], hidden: true },
  {
    command: "grep -n 'x'\tfile\nnext — café 日本",
    lines: ["grep -n 'x'\tfile", 'next — café 日本'],
  },
];

const ALLOW = { optionId: 'yes', name: 'Allow', kind: 'allow_once' };

const askToRun = (command: string, index: number): ScriptedStep => ({
  ask: {
    toolCall: {
      toolCallId: `command-${index}`,
      title: `Command ${index + 1}`,
      kind: 'execute',
      rawInput: { command },
    },
    options: [ALLOW],
  },
});

const HIDDEN_NOTE =
  'This command contains hidden characters that can make it look different from what runs. They are shown here as ⟨U+…⟩.';

test('a permission card lays out the command one statement per line and shows hidden characters', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    { 'Run the commands': COMMAND_ROWS.map(({ command }, index) => askToRun(command, index)) },
    async ({ surface, send }) => {
      await send('Run the commands');
      const allow = surface.getByRole('button', { name: 'Allow', exact: true });
      const blocks = surface.getByTestId('agent-thread-permission-command');
      for (let index = 0; index < COMMAND_ROWS.length; index += 1) {
        await expect(blocks).toHaveCount(index + 1);
        await allow.click();
      }
      await expect(allow).toHaveCount(0);

      const shown = await blocks.evaluateAll((nodes) =>
        nodes.map((node) => {
          const spans = Array.from(node.querySelectorAll('code > span'));
          const left = spans.map((span) => {
            const text = document.createRange();
            text.selectNodeContents(span);
            return text.getClientRects()[0]?.left ?? 0;
          });
          return {
            lines: spans.map((span) => span.textContent),
            continued: left.flatMap((x, line) => (x > (left[0] ?? x) ? [line] : [])),
            hidden: node.querySelector('p') !== null,
          };
        }),
      );
      expect(shown).toEqual(
        COMMAND_ROWS.map(({ lines, continued, hidden }) => ({
          lines,
          continued: continued === undefined ? [] : [continued],
          hidden: hidden === true,
        })),
      );
      await expect(blocks.filter({ hasText: 'rm⟨U+200B⟩ -rf' }).locator('p')).toHaveText(
        HIDDEN_NOTE,
      );
    },
  );
});

const TERMINAL_LINES: readonly { readonly printed: string; readonly shown: string }[] = [
  { printed: '\x1b[32mPASS\x1b[0m suite', shown: 'PASS suite' },
  { printed: 'progress\x1b[2K\x1b[1G100%', shown: 'progress100%' },
  { printed: '\x1b]0;window title\x07visible', shown: 'visible' },
  { printed: '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\', shown: 'link' },
  { printed: 'just text — no escapes', shown: 'just text — no escapes' },
  { printed: 'downloading 10%\rdownloading 50%\rdownloading 100%', shown: 'downloading 100%' },
  { printed: '\x1b[33m10%\x1b[0m\r\x1b[32m100%\x1b[0m', shown: '100%' },
  { printed: 'hello\r', shown: 'hello' },
  { printed: '10%\r100%\r', shown: '100%' },
  { printed: 'done', shown: 'done' },
];

const TERMINAL_OUTPUT = TERMINAL_LINES.map(({ printed }) => printed).join('\n');

test('a terminal shows the text a person would see, without color codes and with each progress line at its last frame', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run the build': [
        {
          terminal: {
            command: process.execPath,
            args: ['-e', `process.stdout.write(${JSON.stringify(TERMINAL_OUTPUT)})`],
            toolCall: {
              sessionUpdate: 'tool_call',
              toolCallId: 'build',
              title: 'Run the build',
              kind: 'execute',
              status: 'in_progress',
            },
          },
        },
        { gate: 'build-finished' },
      ],
    },
    async ({ surface, send, row }) => {
      await send('Run the build');
      await row('Run the build').click();
      const terminal = surface.getByTestId('agent-thread-terminal');
      await expect(terminal.getByTestId('agent-thread-terminal-exit')).toHaveText('exit 0');
      await expect
        .poll(() =>
          terminal
            .locator('pre > span')
            .last()
            .evaluate((span) => span.textContent),
        )
        .toBe(TERMINAL_LINES.map(({ shown }) => shown).join('\n'));
    },
  );
});
