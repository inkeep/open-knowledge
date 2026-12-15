import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, test } from 'vitest';
import {
  statusNotifierWatcherAppeared,
  watchStatusNotifierWatcher,
} from './status-notifier-watch.ts';

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
});

const BUS_LINES = [
  'Monitoring signals from all objects owned by org.freedesktop.DBus',
  'The name org.freedesktop.DBus is owned by org.freedesktop.DBus',
  "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged (':1.90', '', ':1.90')",
  "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged ('org.kde.StatusNotifierWatcher', ':1.40', '')",
  "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged ('org.kde.StatusNotifierWatcherX', '', ':1.44')",
  "/org/freedesktop/DBus: org.freedesktop.DBus.NameOwnerChanged ('org.kde.StatusNotifierWatcher', '', ':1.41')",
];

test('only a StatusNotifier watcher gaining an owner counts as appearing', () => {
  expect(BUS_LINES.map(statusNotifierWatcherAppeared)).toEqual([
    false,
    false,
    false,
    false,
    false,
    true,
  ]);
});

test('a bus monitor reporting the watcher appearing calls back once per appearance and is stopped on close', async () => {
  const started: { file: string; args: readonly string[] }[] = [];
  let appearances = 0;
  const { promise: appeared, resolve: resolveAppeared } = Promise.withResolvers<void>();
  const script = `${BUS_LINES.map((line) => `console.log(${JSON.stringify(line)});`).join('')}setInterval(() => undefined, 1000);`;
  const watch = watchStatusNotifierWatcher({
    spawn: (file, args) => {
      started.push({ file, args });
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    },
    appeared: () => {
      appearances += 1;
      resolveAppeared();
    },
    log: (_fields, message) => {
      throw new Error(message);
    },
  });
  await appeared;
  expect(appearances).toBe(1);
  expect(started).toEqual([
    {
      file: 'gdbus',
      args: [
        'monitor',
        '--session',
        '--dest',
        'org.freedesktop.DBus',
        '--object-path',
        '/org/freedesktop/DBus',
      ],
    },
  ]);
  const child = children[0];
  if (child === undefined) throw new Error('the bus monitor was not started');
  const exited = once(child, 'exit');
  watch.close();
  await exited;
  expect(child.signalCode).toBe('SIGTERM');
});

test('without gdbus the watch logs that it is skipped and the tray keeps running', async () => {
  const logged: string[] = [];
  const { promise: done, resolve: failed } = Promise.withResolvers<void>();
  const watch = watchStatusNotifierWatcher({
    spawn: (_file, args) => {
      const child = spawn('/nonexistent/ok-gdbus', [...args], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(child);
      return child;
    },
    appeared: () => {
      throw new Error('nothing can appear without a bus monitor');
    },
    log: (_fields, message) => {
      logged.push(message);
      failed();
    },
  });
  await done;
  watch.close();
  expect(logged).toEqual([
    'gdbus is not available, so the tray is not recreated when a StatusNotifier host appears later',
  ]);
});
