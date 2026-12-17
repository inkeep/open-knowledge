import { ControlError } from '@inkeep/openknowledge-core/server';
import { type Command, CommanderError } from 'commander';
import { describe, expect, test } from 'vitest';
import { COMMAND_EXIT, EXIT } from '../brain/generator/exit-codes.ts';
import { startAtLoginCommand, startAtLoginText } from './start-at-login.ts';

test('a future login choice still reports pending macOS approval', () => {
  expect(startAtLoginText({ chosen: 'minimized', system: 'needs_approval' }, 'darwin')).toContain(
    'System Settings > General > Login Items & Extensions',
  );
});

test('a future login choice never becomes a suggested command', () => {
  expect(startAtLoginText({ chosen: 'minimized', system: 'not_registered' })).toBe(
    'Start at login: Unknown.',
  );
});

const UNANSWERED = 'Control socket did not answer.';

async function runUnanswered(argv: readonly string[]) {
  let out = '';
  let err = '';
  const command = startAtLoginCommand({
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    control: async () => async () => {
      throw new ControlError('failed', UNANSWERED);
    },
    platform: 'darwin',
  });
  const all = (root: Command): Command[] => [root, ...root.commands.flatMap(all)];
  for (const sub of all(command)) sub.exitOverride();
  const exit = await command.parseAsync([...argv], { from: 'user' }).then(
    () => EXIT.ok,
    (error: unknown) =>
      error instanceof CommanderError && error.code === COMMAND_EXIT
        ? error.exitCode
        : `escaped the command: ${String(error)}`,
  );
  return { out, err, exit };
}

describe('when the background process cannot answer the Start at login call', () => {
  test.each([[['status', '--json']], [['app', '--format', 'json']]])(
    '%j prints a host-failed error object and exits with the service code',
    async (argv) => {
      const result = await runUnanswered(argv);
      expect(result.exit).toBe(EXIT.service);
      expect(JSON.parse(result.out)).toEqual({
        error: {
          code: 'host-failed',
          message: `The background process could not answer: ${UNANSWERED}`,
        },
      });
      expect(result.err).toBe('');
    },
  );

  test('in text it says the background process could not answer and exits with the service code', async () => {
    const result = await runUnanswered(['off']);
    expect(result.exit).toBe(EXIT.service);
    expect(result.err).toBe(`The background process could not answer: ${UNANSWERED}\n`);
    expect(result.out).toBe('');
  });
});
