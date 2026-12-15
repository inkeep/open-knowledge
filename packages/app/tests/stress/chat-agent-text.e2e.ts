import type { Locator } from '@playwright/test';
import { expect } from './_helpers';
import { says, thinks } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

const sendEach = async (
  surface: Locator,
  send: (prompt: string) => Promise<void>,
  prompts: readonly string[],
): Promise<void> => {
  for (const prompt of prompts) {
    await send(prompt);
    await expect(surface.getByRole('button', { name: 'Stop' })).toBeHidden();
  }
};

interface MathRow {
  readonly text: string;
  readonly blocks: number;
  readonly formulas: number;
  readonly shows?: readonly string[];
  readonly code?: readonly string[];
}

const PID_LINE = '$$ is the shell PID.';

const MATH_ROWS: readonly MathRow[] = [
  {
    text: 'The variance is\n\n$$\n\\sigma^2\n$$\n\nDone.',
    blocks: 1,
    formulas: 1,
    shows: ['The variance is', 'Done.'],
  },
  {
    text: '$$\\begin{aligned}\na &= 1\n\\end{aligned}$$\n\n**after**',
    blocks: 1,
    formulas: 1,
    shows: ['after'],
  },
  { text: '  $$\n  x^2 $$', blocks: 1, formulas: 1 },
  { text: `${PID_LINE}\n\n**after**\n$$`, blocks: 0, formulas: 0, shows: [PID_LINE, 'after\n$$'] },
  { text: '$$\n\nx', blocks: 0, formulas: 0, shows: ['$$x'] },
  {
    text: '$$\n\\begin{aligned}\na &= 1\n\nb &= 2\n\\end{aligned}\n$$\n\nafter',
    blocks: 1,
    formulas: 1,
    shows: ['b=2', 'after'],
  },
  { text: `${PID_LINE}\r\n\r\n**after**`, blocks: 0, formulas: 0, shows: [`${PID_LINE}after`] },
  {
    text: `${PID_LINE}\n\`\`\`sh\necho $$\n$$\n\`\`\`\n\n**after**`,
    blocks: 0,
    formulas: 0,
    shows: [PID_LINE, 'after'],
    code: ['echo $$$$'],
  },
  {
    text: `\`\`\`\n\`\`\`ts\n$$\n\`\`\`\n${PID_LINE}\n\nafter`,
    blocks: 0,
    formulas: 0,
    shows: [PID_LINE, 'after'],
    code: ['```ts$$'],
  },
  {
    text: '$$x$$ is inline\n\n```sh\n$$\necho $$\n```\n\nIn bash, $$ is the PID.',
    blocks: 0,
    formulas: 1,
    shows: ['is inline', 'In bash, $$ is the PID.'],
    code: ['$$echo $$'],
  },
];

test('an agent message shows a $$ block as math, and a $$ that opens no block as text', async ({
  withScriptedThread,
}) => {
  const prompts = MATH_ROWS.map((_, index) => `Show the math ${index + 1}`);
  await withScriptedThread(
    Object.fromEntries(MATH_ROWS.map(({ text }, index) => [prompts[index], [says(text)]])),
    async ({ surface, send }) => {
      await sendEach(surface, send, prompts);
      const messages = surface.getByTestId('agent-thread-agent-message');
      await expect(messages).toHaveCount(MATH_ROWS.length);
      await expect(messages.locator('.katex-display')).toHaveCount(
        MATH_ROWS.reduce((sum, row) => sum + row.blocks, 0),
      );
      const shown = await messages.evaluateAll((nodes) =>
        nodes.map((node) => ({
          blocks: node.querySelectorAll('.katex-display').length,
          formulas: node.querySelectorAll('.katex').length,
          text: node.textContent ?? '',
          code: Array.from(node.querySelectorAll('pre code'), (code) => code.textContent),
        })),
      );
      for (const [index, row] of MATH_ROWS.entries()) {
        const seen = shown[index];
        expect(seen?.blocks, `math blocks of message ${index + 1}`).toBe(row.blocks);
        expect(seen?.formulas, `formulas of message ${index + 1}`).toBe(row.formulas);
        expect(seen?.text, `message ${index + 1}`).not.toContain('**');
        for (const part of row.shows ?? []) {
          expect(seen?.text, `message ${index + 1}`).toContain(part);
        }
        expect(seen?.code, `code of message ${index + 1}`).toEqual(row.code ?? []);
      }
    },
  );
});

interface ThoughtRow {
  readonly text: string;
  readonly preview: string;
}

const STREAMING_THOUGHTS: readonly ThoughtRow[] = [
  { text: '**Planning the change**\n\nNow **checking the te', preview: 'Now checking the te' },
  {
    text: `${'An earlier paragraph. '.repeat(500)}\n\nThe latest words`,
    preview: 'The latest words',
  },
  { text: 'Earlier\n  \nLatest', preview: 'Latest' },
  { text: 'Plan\n\n```py\nx = 1\n\n# retry the call', preview: '# retry the call' },
  { text: 'Plan\n\n```js\nconst a = 1\n\nconst b = a**2', preview: 'const b = a**2' },
  { text: 'Plan\n\n~~~\nfirst\n\n- not a list', preview: '- not a list' },
  { text: 'Plan\n\n```py\nx  =  1', preview: 'x = 1' },
  { text: 'Plan\n\n```\nx = 1\n\n# not a heading\n```', preview: '# not a heading' },
  { text: '```\ncode\n```\n\nAfter the fence', preview: 'After the fence' },
  { text: 'Planning the edit\n\n```ts', preview: 'Planning the edit' },
];

test('a thought shows its latest line while it streams in, and its first line once it is done', async ({
  withScriptedThread,
}) => {
  const prompts = STREAMING_THOUGHTS.map((_, index) => `Think it over ${index + 1}`);
  await withScriptedThread(
    {
      ...Object.fromEntries(
        STREAMING_THOUGHTS.map(({ text }, index) => [
          prompts[index],
          [thinks(text), { gate: `thought-${index + 1}` }],
        ]),
      ),
      'Think it through': [thinks('**Planning the change**\n\nThen the tests.')],
    },
    async ({ surface, send, openGate }) => {
      const preview = surface
        .getByTestId('agent-thread-thought')
        .last()
        .getByTestId('agent-thread-thought-toggle')
        .locator('span')
        .last();
      for (const [index, row] of STREAMING_THOUGHTS.entries()) {
        await send(prompts[index] ?? '');
        await expect(preview).toHaveText(row.preview);
        openGate(`thought-${index + 1}`);
        await expect(surface.getByRole('button', { name: 'Stop' })).toBeHidden();
      }
      await sendEach(surface, send, ['Think it through']);
      await expect(preview).toHaveText('Planning the change');
    },
  );
});

const UNTRUSTED_OUTPUT = [
  '<script>alert(1)</script>',
  '',
  'see <b>bold</b>',
  '',
  '![a chart](https://example.com/x.png) ![](https://example.com/y.png) ![]()',
  '',
  '```html',
  '<div>kept as code</div>',
  '```',
  '',
  'inline `<b>` stays code',
].join('\n');

test('tool output that is markdown shows raw HTML and images as text', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Read the notes': [
        {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'read-notes',
            title: 'Read notes.md',
            kind: 'read',
            status: 'completed',
            locations: [{ path: '/workspace/notes.md' }],
            content: [{ type: 'content', content: { type: 'text', text: UNTRUSTED_OUTPUT } }],
          },
        },
      ],
    },
    async ({ surface, send, row }) => {
      await sendEach(surface, send, ['Read the notes']);
      await row('Read notes.md').click();
      const output = surface.getByTestId('agent-thread-tool-markdown');
      await expect(output).toContainText('<script>alert(1)</script>');
      await expect(output).toContainText('see <b>bold</b>');
      await expect(output).toContainText('a chart https://example.com/y.png');
      await expect(output.locator('script, b, img')).toHaveCount(0);
      await expect(output.locator('pre code')).toHaveText('<div>kept as code</div>');
      await expect(output.locator('code').filter({ hasText: /^<b>$/ })).toHaveCount(1);
    },
  );
});
