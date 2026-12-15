import { EventEmitter, once } from 'node:events';
import { expect, test } from 'vitest';
import { type DetachedLaunchReply, launchThroughUtility } from './detached-launch.ts';

class LauncherDouble extends EventEmitter {
  killed = false;
  answered: Promise<void> = Promise.resolve();
  readonly exited = once(this, 'exit');
  readonly answer: (launcher: LauncherDouble) => void;

  constructor(answer: (launcher: LauncherDouble) => void) {
    super();
    this.answer = answer;
  }

  postMessage(): void {
    this.answered = new Promise((resolve) =>
      setImmediate(() => {
        this.answer(this);
        resolve();
      }),
    );
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('exit', 0));
    return true;
  }

  reply(reply: DetachedLaunchReply): void {
    this.emit('message', reply);
  }
}

function launch(answer: (launcher: LauncherDouble) => void) {
  const launcher = new LauncherDouble(answer);
  const warnings: [Record<string, unknown>, string][] = [];
  const failures: Record<string, unknown>[] = [];
  launchThroughUtility(
    () => launcher,
    {
      file: '/app/OpenKnowledge Cloud',
      args: ['--background'],
      env: {},
      logPath: '/home/host.log',
    },
    {
      warn: (fields, message) => warnings.push([fields, message]),
      failed: (fields) => failures.push(fields),
    },
  );
  return { launcher, warnings, failures };
}

test('a launch the launcher reports started logs nothing and ends the launcher', async () => {
  const { launcher, warnings, failures } = launch((it) => it.reply({ kind: 'started' }));
  await launcher.answered;
  expect(launcher.killed).toBe(true);
  await launcher.exited;
  expect(failures).toEqual([]);
  expect(warnings).toEqual([]);
});

test('a launch the launcher reports failed logs the reason and the log warning, and ends the launcher', async () => {
  const logWarning = {
    fields: { logPath: '/home/host.log', err: 'Error: EACCES' },
    message: 'host log unavailable',
  };
  const { launcher, warnings, failures } = launch((it) =>
    it.reply({ kind: 'failed', error: 'spawn /app/OpenKnowledge Cloud ENOENT', logWarning }),
  );
  await launcher.answered;
  expect(launcher.killed).toBe(true);
  await launcher.exited;
  expect(failures).toEqual([{ err: 'spawn /app/OpenKnowledge Cloud ENOENT' }]);
  expect(warnings).toEqual([[logWarning.fields, logWarning.message]]);
});

test('a launcher that exits without replying reports its exit code', async () => {
  const { launcher, failures } = launch((it) => it.emit('exit', 1));
  await launcher.answered;
  await launcher.exited;
  expect(failures).toEqual([{ launcherExitCode: 1 }]);
});
