import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { MenuLog } from './tray-view.ts';

export const STATUS_NOTIFIER_WATCHER = 'org.kde.StatusNotifierWatcher';
const BUS_MONITOR = {
  file: 'gdbus',
  args: [
    'monitor',
    '--session',
    '--dest',
    'org.freedesktop.DBus',
    '--object-path',
    '/org/freedesktop/DBus',
  ],
} as const;
const NAME_OWNER_CHANGED = /\.NameOwnerChanged \('([^']*)', '([^']*)', '([^']*)'\)$/;

export function statusNotifierWatcherAppeared(line: string): boolean {
  const change = NAME_OWNER_CHANGED.exec(line.trim());
  return change?.[1] === STATUS_NOTIFIER_WATCHER && change[3] !== '';
}

export interface StatusNotifierWatch {
  readonly close: () => void;
}

export function watchStatusNotifierWatcher(deps: {
  readonly spawn: (file: string, args: readonly string[]) => ChildProcess;
  readonly appeared: () => void;
  readonly log: MenuLog;
}): StatusNotifierWatch {
  const monitor = deps.spawn(BUS_MONITOR.file, BUS_MONITOR.args);
  let closing = false;
  monitor.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT')
      deps.log(
        {},
        'gdbus is not available, so the tray is not recreated when a StatusNotifier host appears later',
      );
    else deps.log({ err }, 'the StatusNotifier bus monitor could not be started');
  });
  monitor.on('exit', (code, signal) => {
    if (!closing && code !== null)
      deps.log({ code, signal }, 'the StatusNotifier bus monitor stopped');
  });
  if (monitor.stdout !== null)
    createInterface({ input: monitor.stdout }).on('line', (line) => {
      if (statusNotifierWatcherAppeared(line)) deps.appeared();
    });
  return {
    close: () => {
      closing = true;
      if (monitor.exitCode === null && monitor.signalCode === null) monitor.kill();
    },
  };
}
