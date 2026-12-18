import { expect } from './_helpers';
import { says } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

const TRANSCRIPT_ROWS = [
  'agent-thread-user-message',
  'agent-thread-tool-call',
  'agent-thread-agent-message',
  'agent-thread-notice',
  'agent-thread-turn-end',
]
  .map((testId) => `[data-testid="${testId}"]`)
  .join(', ');

const AUTH_REQUIRED_CODE = -32000;

test('each turn in an agent chat shows its running time, then how long it took and how it ended', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Hold the turn': [{ gate: 'finish' }, says('The held turn is done.')],
      'Wait for Stop': [{ untilCancelled: true }],
      'Fail the turn': [{ fail: 'the agent stopped' }],
    },
    async ({ surface, send, openGate }) => {
      const working = surface.getByTestId('agent-thread-working');
      const rows = surface.locator(TRANSCRIPT_ROWS);

      await send('Hold the turn');
      await expect(working).toContainText(/Working for [1-9]\d?s/);
      openGate('finish');
      await expect(working).toHaveCount(0);
      const worked = [
        /Hold the turn/,
        /The held turn is done\./,
        /^Worked for (?:\d+m \d{1,2}s|[1-9]\d?s)$/,
      ];
      await expect(rows).toHaveText(worked);

      await send('Wait for Stop');
      await surface.getByRole('button', { name: 'Stop' }).click();
      const stopped = [...worked, /Wait for Stop/, /^Interrupted after (?:\d+m )?\d{1,2}s$/];
      await expect(rows).toHaveText(stopped);

      await send('Fail the turn');
      await expect(rows).toHaveText([
        ...stopped,
        /Fail the turn/,
        /didn.t reach/,
        /^Failed after (?:\d+m )?\d{1,2}s$/,
      ]);
    },
  );
});

test('a turn whose agent process dies reads as failed, below the notice that the agent stopped unexpectedly', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    { 'Crash the turn': [{ gate: 'crash' }, { exit: 3 }] },
    async ({ surface, send, openGate }) => {
      await send('Crash the turn');
      await expect(surface.getByTestId('agent-thread-working')).toContainText(/Working for/);
      openGate('crash');
      await expect(surface.locator(TRANSCRIPT_ROWS)).toHaveText([
        /Crash the turn/,
        /stopped unexpectedly/,
        /^Failed after (?:\d+m )?\d{1,2}s$/,
      ]);
    },
  );
});

test('a turn that runs a tool shows how long it took below the reply, not between the tool and the reply', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run a tool': [
        {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'run-tests',
            title: 'Run tests',
            kind: 'execute',
            status: 'in_progress',
          },
        },
        {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'run-tests',
            status: 'completed',
          },
        },
        says('The tool ran.'),
      ],
    },
    async ({ surface, send }) => {
      await send('Run a tool');
      await expect(surface.locator(TRANSCRIPT_ROWS)).toHaveText([
        /Run a tool/,
        /Run tests/,
        /The tool ran\./,
        /^Worked for (?:\d+m )?\d{1,2}s$/,
      ]);
      await expect(surface.getByTestId('agent-thread-tool-duration')).toHaveText(/^\d+(?:ms|s)$/);
    },
  );
});

test('a turn resent with Try again after the agent asked to sign in shows one line for how long it took', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Sign in first': [
        { fail: 'Authentication required', code: AUTH_REQUIRED_CODE, untilGate: 'signed-in' },
        says('Answered after signing in.'),
      ],
    },
    async ({ surface, submit, openGate }) => {
      await submit('Sign in first');
      const tryAgain = surface.getByTestId('agent-thread-retry');
      await expect(tryAgain).toBeVisible();
      openGate('signed-in');
      await tryAgain.click();
      await expect(surface.locator(TRANSCRIPT_ROWS)).toHaveText([
        /Sign in first/,
        /Answered after signing in\./,
        /^Worked for (?:\d+m )?\d{1,2}s$/,
      ]);
    },
    { authMethods: [{ id: 'scripted-login', name: 'Scripted login' }] },
  );
});
