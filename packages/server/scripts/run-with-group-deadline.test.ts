import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { GROUP_DEADLINE_EXIT, GROUP_DEADLINE_RUNNER } from './run-with-group-deadline.mjs';

const HELD_COMMAND_BOUND_MS = 30_000;

function heldNodeCommand(): string[] {
  return [
    process.execPath,
    '-e',
    [
      `setTimeout(() => process.exit(0), ${HELD_COMMAND_BOUND_MS});`,
      "process.stdout.write('ready\\n');",
    ].join('\n'),
  ];
}

function heldCommandIgnoringTerm(): string[] {
  return ['sh', '-c', `trap '' TERM; echo ready; exec sleep ${HELD_COMMAND_BOUND_MS / 1_000}`];
}

function startRunner(deadlineMs: number, command: string[]) {
  const runner = spawn(process.execPath, [GROUP_DEADLINE_RUNNER, String(deadlineMs), ...command], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  onTestFinished(() => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
  });
  let stdout = '';
  let stderr = '';
  runner.stdout.setEncoding('utf8');
  runner.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    runner.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('ready\n')) resolve();
    });
    runner.once('close', (code, signal) => {
      reject(
        new Error(
          `the runner closed before its command was ready (code ${code}, signal ${signal}); stderr: ${stderr}`,
        ),
      );
    });
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    runner.once('close', (code, signal) => resolve({ code, signal })),
  );
  return { runner, ready, closed, stderr: () => stderr };
}

test.skipIf(process.platform === 'win32')(
  'an interrupt of the runner stops the command it runs in its own process group',
  async () => {
    const { runner, ready, closed } = startRunner(HELD_COMMAND_BOUND_MS * 2, heldNodeCommand());
    await ready;

    runner.kill('SIGINT');

    expect(await closed).toEqual({ code: 128 + 15, signal: null });
  },
);

test.skipIf(process.platform === 'win32')(
  'a SIGKILL of the runner still stops the command it runs in its own process group',
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'group-deadline-lifeline-'));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const stopped = join(scratch, 'stopped');
    const { runner, ready, closed } = startRunner(HELD_COMMAND_BOUND_MS * 2, [
      process.execPath,
      '-e',
      [
        `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(stopped)}, ''); process.exit(0); });`,
        `setTimeout(() => process.exit(0), ${HELD_COMMAND_BOUND_MS});`,
        "process.stdout.write('ready\\n');",
      ].join('\n'),
    ]);
    await ready;

    runner.kill('SIGKILL');

    expect(await closed).toEqual({ code: null, signal: 'SIGKILL' });
    await expect.poll(() => existsSync(stopped), { timeout: HELD_COMMAND_BOUND_MS / 2 }).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'a command that ignores SIGTERM at its deadline still ends the run as a deadline failure',
  async () => {
    const { ready, closed, stderr } = startRunner(1_000, heldCommandIgnoringTerm());
    await ready;

    expect(await closed).toEqual({ code: GROUP_DEADLINE_EXIT, signal: null });
    expect(stderr()).toMatch(
      /did not finish within 1000ms, so its process group was sent SIGTERM, and SIGKILL/,
    );
  },
);
