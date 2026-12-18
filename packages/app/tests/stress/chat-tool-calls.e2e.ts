import type { Locator } from '@playwright/test';
import { expect } from './_helpers';
import type { ScriptedStep } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

type ToolStatus = 'in_progress' | 'completed' | 'failed';

interface ToolCall {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: 'execute' | 'other' | 'switch_mode' | 'read' | 'edit';
  readonly status: ToolStatus;
  readonly text?: string;
  readonly path?: string;
  readonly toolName?: string;
}

const textContent = (text: string) => [{ type: 'content', content: { type: 'text', text } }];

const toolCallUpdate = (call: ToolCall) => ({
  sessionUpdate: 'tool_call',
  toolCallId: call.toolCallId,
  title: call.title,
  kind: call.kind,
  status: call.status,
  ...(call.path === undefined ? {} : { locations: [{ path: call.path }] }),
  ...(call.toolName === undefined ? {} : { _meta: { claudeCode: { toolName: call.toolName } } }),
  ...(call.text === undefined ? {} : { content: textContent(call.text) }),
});

const toolCall = (call: ToolCall): ScriptedStep => ({ update: toolCallUpdate(call) });

const runTests = (status: ToolStatus, text?: string): ToolCall => ({
  toolCallId: 'run-tests',
  title: 'Run tests',
  kind: 'execute',
  status,
  text,
});

const upload = (file: string, status: ToolStatus): ScriptedStep =>
  toolCall({
    toolCallId: `upload-${file}`,
    title: `Upload ${file}`,
    kind: 'execute',
    status,
    path: `/workspace/artworks/${file}`,
    text: `Could not upload ${file}`,
  });

const toolUpdate = (
  toolCallId: string,
  change: Readonly<Record<string, unknown>>,
): ScriptedStep => ({
  update: { sessionUpdate: 'tool_call_update', toolCallId, ...change },
});

const uploadStatus = (file: string, status: ToolStatus): ScriptedStep =>
  toolUpdate(`upload-${file}`, { status });

const allowOnce = (file: string): ScriptedStep => ({
  permission: {
    toolCall: { toolCallId: `upload-${file}`, title: `Upload ${file}`, kind: 'execute' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  },
});

const CUBISTS = ['gleizes.jpg', 'exter.jpg', 'rivera.jpg'];
const FAUVES = ['matisse.jpg', 'derain.jpg', 'vlaminck.jpg'];

test('a running tool call reads as stopped from the moment Stop is pressed', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run the tests': [
        {
          terminal: {
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            toolCall: toolCallUpdate(runTests('in_progress')),
          },
        },
        { untilCancelled: true },
        { gate: 'stop-acknowledged' },
      ],
    },
    async ({ surface, send, openGate, row }) => {
      await send('Run the tests');
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-working')).toContainText('Run tests');

      await surface.getByRole('button', { name: 'Stop' }).click();

      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-working')).toContainText('Stopping…');
      await row('Run tests').click();
      await expect(surface.getByTestId('agent-thread-terminal-stopped')).toBeVisible();

      openGate('stop-acknowledged');

      await expect(surface.getByTestId('agent-thread-working')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?stopped$/,
      );
    },
  );
});

test('a tool call that ran when its chat closed reads as stopped in Chat history', async ({
  page,
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run the tests': [toolCall(runTests('in_progress', 'starting')), { gate: 'never' }],
    },
    async ({ surface, send, row, threadId }) => {
      await send('Run the tests');
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toBeVisible();

      await surface.getByRole('button', { name: 'Close Run the tests' }).click();
      await expect(surface).toBeHidden();
      await page.getByTestId('header-pane-button-agents').click();
      await surface.getByRole('button', { name: 'Chat history' }).click();
      await page.getByTestId(`agent-thread-history-open-${threadId}`).click();

      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?stopped$/,
      );
      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-turn-end')).toHaveText([
        /^Interrupted after (?:\d+m )?\d{1,2}s$/,
      ]);
    },
  );
});

test('failures of one tool in a row fold into one row, and other failures keep their own rows', async ({
  withScriptedThread,
}) => {
  const failedOther = (toolCallId: string, title: string, kind: ToolCall['kind'] = 'other') =>
    toolCall({ toolCallId, title, kind, status: 'failed', text: 'blocked' });
  const failedNative = (toolName: string, title: string, kind: ToolCall['kind']) =>
    toolCall({ toolCallId: title, title, kind, status: 'failed', toolName, text: 'blocked' });
  const approved = ['braque.jpg', 'gris.jpg', 'leger.jpg'];
  await withScriptedThread(
    {
      'Run the tests': [toolCall(runTests('failed', 'The tests did not start'))],
      'Upload the cubists': CUBISTS.map((file) => upload(file, 'failed')),
      'Upload the fauves': [
        ...FAUVES.map((file) => upload(file, 'completed')),
        upload('dufy.jpg', 'failed'),
      ],
      'Upload with approval': approved.flatMap((file) => [
        upload(file, 'in_progress'),
        allowOnce(file),
        uploadStatus(file, 'failed'),
      ]),
      'Tidy the artworks': [
        failedOther('fetch', 'Fetch the price list'),
        failedOther('resize', 'Resize the thumbnails'),
        failedOther('retitle', 'Retitle the scans'),
      ],
      'Tag the artworks': [0, 1, 2].map((index) => failedOther(`tag-${index}`, 'Tag the artworks')),
      'Check the build': [
        failedNative('Bash', 'Bash step', 'execute'),
        failedNative('BashOutput', 'BashOutput step', 'execute'),
        failedNative('KillShell', 'KillShell step', 'execute'),
      ],
      'Check the build again': ['Grep', 'Glob'].flatMap((toolName) =>
        [0, 1, 2].map((attempt) => failedNative(toolName, `${toolName} try ${attempt}`, 'execute')),
      ),
      'Update the todos': [1, 2, 3].map((index) =>
        failedNative('TodoWrite', `Update todo ${index}`, 'other'),
      ),
      'Plan the tidy': (['other', 'switch_mode', 'other'] as const).map((kind, index) =>
        failedOther(`mode-${index}`, 'Switch to plan mode', kind),
      ),
    },
    async ({ surface, send, row, foldedRow }) => {
      await send('Run the tests');
      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?failed$/,
      );

      await send('Upload the cubists');
      await expect(foldedRow('3 × Run gleizes.jpg')).toHaveAccessibleName(
        /^3 × Run\s*gleizes\.jpg, exter\.jpg \+1 more\s*(?:\d+(?:ms|s)\s*)?failed$/,
      );
      await expect(
        foldedRow('3 × Run gleizes.jpg').getByTestId('agent-thread-tool-failed'),
      ).toBeVisible();
      for (const file of CUBISTS) {
        await expect(row(`Upload ${file}`)).toHaveCount(0);
        await expect(surface.getByText(`Could not upload ${file}`)).toHaveCount(0);
      }

      await send('Upload the fauves');
      await expect(foldedRow('3 × Run matisse.jpg')).toHaveAccessibleName(
        /^3 × Run\s*matisse\.jpg, derain\.jpg \+1 more$/,
      );
      await expect(row('Upload dufy.jpg')).toHaveAttribute('aria-expanded', 'true');
      await expect(surface.getByText('Could not upload dufy.jpg')).toBeVisible();

      await send('Upload with approval');
      for (const file of approved) {
        await expect(surface.getByTestId('agent-thread-permission')).toContainText(file);
        await surface.getByRole('button', { name: 'Allow' }).click();
      }
      await expect(foldedRow('3 × Run braque.jpg')).toHaveAccessibleName(
        /^3 × Run\s*braque\.jpg, gris\.jpg \+1 more\s*(?:\d+(?:ms|s)\s*)?failed$/,
      );
      for (const file of approved) await expect(row(`Upload ${file}`)).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-permission')).toHaveCount(0);

      await send('Tidy the artworks');
      for (const title of ['Fetch the price list', 'Resize the thumbnails', 'Retitle the scans']) {
        await expect(row(title)).toHaveAccessibleName(/failed$/);
      }

      await send('Tag the artworks');
      await expect(foldedRow('3 × Tag the artworks')).toHaveAccessibleName(
        /^3 × Tag the artworks\b.*failed$/,
      );

      await send('Check the build');
      for (const title of ['Bash step', 'BashOutput step', 'KillShell step']) {
        await expect(row(title)).toHaveAccessibleName(/failed$/);
      }

      await send('Check the build again');
      await expect(foldedRow('3 × Grep')).toHaveAccessibleName(/^3 × Grep\b.*failed$/);
      await expect(foldedRow('3 × Glob')).toHaveAccessibleName(/^3 × Glob\b.*failed$/);

      await send('Update the todos');
      await expect(foldedRow('3 × TodoWrite')).toHaveAccessibleName(/^3 × TodoWrite\b.*failed$/);

      await send('Plan the tidy');
      await expect(row('Switch to plan mode')).toHaveCount(3);
      await expect(surface.getByTestId('agent-thread-tool-group-expand')).toHaveCount(7);
    },
  );
});

test('expanding folded failures lists each one closed, with focus on the first', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    { 'Upload the cubists': CUBISTS.map((file) => upload(file, 'failed')) },
    async ({ surface, send, row, foldedRow }) => {
      await send('Upload the cubists');

      await foldedRow('3 × Run').press('Enter');

      await expect(row('Upload gleizes.jpg')).toBeFocused();
      await expect(surface.getByTestId('agent-thread-tool-call')).toHaveCount(3);
      for (const file of CUBISTS) {
        await expect(row(`Upload ${file}`)).toHaveAttribute('aria-expanded', 'false');
        await expect(row(`Upload ${file}`).getByTestId('agent-thread-tool-failed')).toBeVisible();
      }
      await expect(surface.getByText('Could not upload gleizes.jpg')).toHaveCount(0);

      await row('Upload gleizes.jpg').click();
      await expect(surface.getByText('Could not upload gleizes.jpg')).toBeVisible();
    },
  );
});

test('a failure that joins or leaves failures you expanded follows the run, and your own choice wins', async ({
  withScriptedThread,
}) => {
  const failedTag = (index: number, status: ToolStatus, text = 'blocked'): ScriptedStep =>
    toolCall({
      toolCallId: `tag-${index}`,
      title: 'Tag the artworks',
      kind: 'other',
      status,
      text,
    });
  await withScriptedThread(
    {
      'Upload the cubists': [
        ...CUBISTS.map((file) => upload(file, 'failed')),
        upload('leger.jpg', 'in_progress'),
        { gate: 'leger-fails' },
        uploadStatus('leger.jpg', 'failed'),
      ],
      'Upload the fauves': [
        ...FAUVES.map((file) => upload(file, 'failed')),
        upload('dufy.jpg', 'in_progress'),
        { gate: 'dufy-fails' },
        uploadStatus('dufy.jpg', 'failed'),
      ],
      'Upload the futurists': [
        ...['boccioni.jpg', 'balla.jpg', 'severini.jpg', 'carra.jpg'].map((file) =>
          upload(file, 'in_progress'),
        ),
        ...['balla.jpg', 'severini.jpg', 'carra.jpg'].map((file) => uploadStatus(file, 'failed')),
        { gate: 'boccioni-fails' },
        uploadStatus('boccioni.jpg', 'failed'),
      ],
      'Upload the orphists': [
        ...['delaunay.jpg', 'kupka.jpg', 'picabia.jpg'].map((file) => upload(file, 'failed')),
        upload('terk.jpg', 'in_progress'),
        upload('villon.jpg', 'in_progress'),
        { gate: 'villon-fails' },
        uploadStatus('villon.jpg', 'failed'),
        { gate: 'terk-fails' },
        uploadStatus('terk.jpg', 'failed'),
      ],
      'Tag everything': [
        failedTag(0, 'failed'),
        failedTag(1, 'failed'),
        failedTag(2, 'failed'),
        failedTag(3, 'in_progress', 'Could not tag the sculptures'),
        { gate: 'tag-fails' },
        toolUpdate('tag-3', { status: 'failed' }),
        { gate: 'tag-renamed' },
        toolUpdate('tag-3', { title: 'Tag the sculptures' }),
      ],
    },
    async ({ surface, send, openGate, row, foldedRow }) => {
      await send('Upload the cubists');
      await foldedRow('3 × Run gleizes.jpg').click();
      await expect(row('Upload leger.jpg')).toHaveAccessibleName(/running$/);
      openGate('leger-fails');
      await expect(row('Upload leger.jpg')).toHaveAccessibleName(/failed$/);
      await expect(row('Upload leger.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(surface.getByText('Could not upload leger.jpg')).toHaveCount(0);

      await send('Upload the fauves');
      await foldedRow('3 × Run matisse.jpg').click();
      await row('Upload dufy.jpg').click();
      await expect(row('Upload dufy.jpg')).toHaveAttribute('aria-expanded', 'true');
      openGate('dufy-fails');
      await expect(row('Upload dufy.jpg')).toHaveAccessibleName(/failed$/);
      await expect(row('Upload dufy.jpg')).toHaveAttribute('aria-expanded', 'true');
      await expect(surface.getByText('Could not upload dufy.jpg')).toBeVisible();

      await send('Upload the futurists');
      await foldedRow('3 × Run balla.jpg').click();
      await expect(row('Upload carra.jpg')).toBeVisible();
      openGate('boccioni-fails');
      await expect(row('Upload boccioni.jpg')).toHaveAccessibleName(/failed$/);
      for (const file of ['boccioni.jpg', 'balla.jpg', 'severini.jpg', 'carra.jpg']) {
        await expect(row(`Upload ${file}`)).toBeVisible();
      }
      await expect(foldedRow('4 × Run')).toHaveCount(0);

      await send('Upload the orphists');
      await foldedRow('3 × Run delaunay.jpg').click();
      openGate('villon-fails');
      await expect(row('Upload villon.jpg')).toHaveAttribute('aria-expanded', 'true');
      await expect(surface.getByText('Could not upload villon.jpg')).toBeVisible();
      openGate('terk-fails');
      await expect(row('Upload terk.jpg')).toHaveAccessibleName(/failed$/);
      await expect(row('Upload villon.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(surface.getByText('Could not upload villon.jpg')).toHaveCount(0);

      await send('Tag everything');
      await foldedRow('3 × Tag the artworks').click();
      openGate('tag-fails');
      const tagRows = surface.getByRole('button', {
        name: /^Tag the artworks\s*(?:\d+(?:ms|s)\s*)?failed$/,
      });
      await expect(tagRows).toHaveCount(4);
      await expect(tagRows.nth(3)).toHaveAttribute('aria-expanded', 'false');
      openGate('tag-renamed');
      await expect(row('Tag the sculptures')).toHaveAttribute('aria-expanded', 'true');
      await expect(surface.getByText('Could not tag the sculptures')).toBeVisible();
    },
  );
});

test('a failure that closes when it joins expanded failures hands focus to its row only if focus was inside it', async ({
  page,
  withScriptedThread,
}) => {
  const joining = (run: {
    readonly folded: readonly string[];
    readonly running: string;
    readonly open: readonly string[];
    readonly gate: string;
  }) => [
    ...run.folded.map((file) => upload(file, 'failed')),
    upload(run.running, 'in_progress'),
    ...run.open.map((file) => upload(file, 'failed')),
    { gate: run.gate },
    uploadStatus(run.running, 'failed'),
  ];
  await withScriptedThread(
    {
      'Upload the cubists': joining({
        folded: CUBISTS,
        running: 'leger.jpg',
        open: ['gris.jpg', 'blanchard.jpg'],
        gate: 'leger-fails',
      }),
      'Upload the fauves': joining({
        folded: FAUVES,
        running: 'dufy.jpg',
        open: ['marquet.jpg'],
        gate: 'dufy-fails',
      }),
    },
    async ({ send, openGate, row, card, foldedRow }) => {
      const copyError = (file: string): Locator =>
        card(`Upload ${file}`).getByRole('button', { name: 'Copy error' });

      await send('Upload the cubists');
      await foldedRow('3 × Run gleizes.jpg').click();
      await row('Upload gris.jpg').press('Tab');
      await expect(copyError('gris.jpg')).toBeFocused();
      await row('Upload blanchard.jpg').press('Tab');
      await expect(copyError('blanchard.jpg')).toBeFocused();
      openGate('leger-fails');
      await expect(row('Upload blanchard.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(row('Upload gris.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(row('Upload blanchard.jpg')).toBeFocused();

      await send('Upload the fauves');
      await foldedRow('3 × Run matisse.jpg').click();
      await row('Upload marquet.jpg').press('Tab');
      await expect(copyError('marquet.jpg')).toBeFocused();
      await page.getByRole('banner').click({ position: { x: 300, y: 10 } });
      await expect(page.locator('body')).toBeFocused();
      openGate('dufy-fails');
      await expect(row('Upload marquet.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('body')).toBeFocused();
    },
  );
});

test('a success that joins successes you expanded fades its check at its own deadline', async ({
  page,
  withScriptedThread,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await withScriptedThread(
    {
      'Upload the cubists': [
        ...CUBISTS.map((file) => upload(file, 'completed')),
        upload('leger.jpg', 'in_progress'),
        upload('gris.jpg', 'in_progress'),
        { gate: 'gris-done' },
        uploadStatus('gris.jpg', 'completed'),
        { gate: 'leger-done' },
        uploadStatus('leger.jpg', 'completed'),
      ],
    },
    async ({ send, openGate, row, foldedRow }) => {
      const check = (file: string): Locator =>
        row(`Upload ${file}`).getByTestId('agent-thread-tool-check');
      const pageTaskTurn = (): Promise<void> =>
        page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              const { port1, port2 } = new MessageChannel();
              port1.onmessage = () => resolve();
              port2.postMessage(null);
            }),
        );
      await send('Upload the cubists');
      await foldedRow('3 × Run gleizes.jpg').click();
      await expect(row('Upload gris.jpg')).toHaveAccessibleName(/running$/);
      const clockPauseAt = await page.evaluate(() => Date.now());
      await page.clock.setFixedTime(clockPauseAt);
      await page.clock.pauseAt(clockPauseAt);
      await page.clock.setSystemTime(clockPauseAt);

      openGate('gris-done');
      await expect(check('gris.jpg')).toHaveCSS('opacity', '1');
      await page.clock.runFor(700);
      openGate('leger-done');
      await expect(check('leger.jpg')).toHaveCSS('opacity', '1');
      await page.clock.runFor(699);
      await pageTaskTurn();
      await expect(check('gris.jpg')).toHaveCSS('opacity', '1');

      await page.clock.runFor(1);
      await expect(check('gris.jpg')).toHaveCSS('opacity', '0');
      await expect(check('leger.jpg')).toHaveCSS('opacity', '1');
    },
  );
});

test('a long tool name leaves the failed badge in view in a narrow chat', async ({
  page,
  withScriptedThread,
}) => {
  const longName = 'mcp__a-very-long-upload-server-name__upload_artwork_with_a_long_tool_name';
  await page.setViewportSize({ width: 400, height: 800 });
  await withScriptedThread(
    {
      'Upload the cubists': [0, 1, 2].map((index) =>
        toolCall({
          toolCallId: `long-${index}`,
          title: longName,
          kind: 'other',
          status: 'failed',
          toolName: longName,
          text: `Could not upload artwork ${index}`,
        }),
      ),
    },
    async ({ surface, send, foldedRow }) => {
      await send('Upload the cubists');

      const badge = foldedRow('3 × ').getByTestId('agent-thread-tool-failed');
      await expect(badge).toBeVisible();
      await expect(badge).toBeInViewport({ ratio: 1 });
      const [badgeBox, rowBox, surfaceBox] = await Promise.all([
        badge.boundingBox(),
        foldedRow('3 × ').boundingBox(),
        surface.boundingBox(),
      ]);
      if (badgeBox === null || rowBox === null || surfaceBox === null) {
        throw new Error('The folded row, its badge or the chat has no box');
      }
      expect(rowBox.width).toBeLessThan(400);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(surfaceBox.x + surfaceBox.width);
    },
  );
});

test('an expanded tool card offers Show all once its output outgrows the cap', async ({
  withScriptedThread,
}) => {
  const output = Array.from({ length: 80 }, (_, index) => `output line ${index + 1}`).join('\n');
  await withScriptedThread(
    {
      'Run the tests': [
        toolCall(runTests('in_progress', 'starting')),
        { gate: 'output-grows' },
        toolUpdate('run-tests', { content: textContent(output) }),
        { gate: 'never' },
      ],
    },
    async ({ surface, send, openGate, row }) => {
      await send('Run the tests');
      await row('Run tests').click();
      const body = surface.getByTestId('agent-thread-tool-body');
      await expect(body).toContainText('starting');
      await expect(surface.getByTestId('agent-thread-tool-show-all')).toHaveCount(0);
      const bodyBeforeGrowth = await body.elementHandle();

      openGate('output-grows');

      await expect(body).toContainText(/output line 80$/);
      await expect(surface.getByTestId('agent-thread-tool-show-all')).toHaveText('Show all');
      await expect(body).toHaveAttribute('data-capped', 'true');
      await expect(row('Run tests')).toHaveAccessibleName(/running$/);
      expect(await bodyBeforeGrowth?.evaluate((element) => element.isConnected)).toBe(true);
    },
  );
});

test('Edit and resend after an approved tool call brings back the message that failed', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Add the logo': [
        upload('logo.png', 'in_progress'),
        allowOnce('logo.png'),
        uploadStatus('logo.png', 'completed'),
      ],
      'Now add the banner': [{ fail: 'the agent stopped' }],
    },
    async ({ surface, send, submit }) => {
      await send('Add the logo');
      await surface.getByRole('button', { name: 'Allow' }).click();
      await submit('Now add the banner');

      await surface.getByTestId('agent-thread-restore').click();

      await expect(surface.getByTestId('agent-thread-composer')).toHaveText('Now add the banner');
      await expect(surface.getByTestId('agent-thread-user-message')).toHaveCount(1);
      await expect(surface.getByTestId('agent-thread-user-message')).toContainText('Add the logo');
      await expect(surface.getByTestId('agent-thread-restore')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-notice')).toHaveCount(0);
    },
  );
});

type RunKind = 'read' | 'edit';

const finishedCall = (turn: string, kind: RunKind, index: number): ScriptedStep =>
  toolCall({
    toolCallId: `${turn}-${index}`,
    title: `${kind === 'read' ? 'Read' : 'Edit'} ${turn}${index}.md`,
    kind,
    status: 'completed',
    path: `/workspace/notes/${turn}${index}.md`,
  });

const between: ScriptedStep = {
  update: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Checking the next files.' },
  },
};

const calls = (turn: string, kinds: readonly (RunKind | 'message')[]): ScriptedStep[] =>
  kinds.map((kind, index) => (kind === 'message' ? between : finishedCall(turn, kind, index)));

const FOLD_TURNS: readonly (readonly [string, readonly (RunKind | 'message')[]])[] = [
  ['Read three notes', ['read', 'read', 'read']],
  ['Read two notes', ['read', 'read']],
  ['Read and edit the notes', ['read', 'read', 'edit', 'read']],
  ['Read the notes in two parts', ['read', 'read', 'message', 'read', 'read']],
  [
    'Read and then edit the notes',
    ['read', 'read', 'read', 'message', 'edit', 'edit', 'edit', 'edit'],
  ],
  ['Read the notes and edit one', ['read', 'read', 'read', 'edit']],
];

const FOLD_ROWS = [
  'fold: 3 × Read',
  'Read b0.md',
  'Read b1.md',
  'Read c0.md',
  'Read c1.md',
  'Edit c2.md',
  'Read c3.md',
  'Read d0.md',
  'Read d1.md',
  'Read d3.md',
  'Read d4.md',
  'fold: 3 × Read',
  'fold: 4 × Edit',
  'fold: 3 × Read',
  'Edit f3.md',
];

test('three or more finished calls of one tool in a row fold into one row, and anything else between them keeps them apart', async ({
  withScriptedThread,
}) => {
  const turns = Object.fromEntries(
    FOLD_TURNS.map(([prompt, kinds], index) => [prompt, calls('abcdef'[index] ?? '', kinds)]),
  );
  await withScriptedThread(turns, async ({ surface, send }) => {
    for (const [prompt] of FOLD_TURNS) {
      await send(prompt);
      await expect(surface.getByRole('button', { name: 'Stop' })).toBeHidden();
    }
    const rows = surface.locator(
      '[data-testid="agent-thread-tool-group"], [data-testid="agent-thread-tool-call"]',
    );
    await expect(rows).toHaveCount(FOLD_ROWS.length);
    const shown = await rows.evaluateAll((nodes) =>
      nodes.map((node) => {
        const label =
          node.querySelector(
            '[data-testid="agent-thread-tool-title"], [data-testid="agent-thread-tool-group-label"]',
          )?.textContent ?? '';
        return node.getAttribute('data-testid') === 'agent-thread-tool-group'
          ? `fold: ${label}`
          : label;
      }),
    );
    expect(shown).toEqual(FOLD_ROWS);
  });
});
