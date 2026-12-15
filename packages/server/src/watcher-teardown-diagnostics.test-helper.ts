import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

interface Observation {
  source: string;
  value?: string;
  unavailable?: string;
}

export function captureWatcherTeardown(pid: number) {
  const observations: Observation[] = [];
  const observe = (source: string, read: () => string): void => {
    try {
      observations.push({ source, value: read() });
    } catch (error) {
      observations.push({
        source,
        unavailable: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (process.platform === 'linux') {
    const root = `/proc/${pid}`;
    let threads: string[] = [];
    observe('task', () => {
      threads = readdirSync(`${root}/task`);
      return threads.join('\n');
    });
    for (const tid of threads) {
      for (const field of ['status', 'wchan', 'syscall', 'stack']) {
        observe(`task/${tid}/${field}`, () => readFileSync(`${root}/task/${tid}/${field}`, 'utf8'));
      }
    }
    let descriptors: string[] = [];
    observe('fd', () => {
      descriptors = readdirSync(`${root}/fd`);
      return descriptors.join('\n');
    });
    for (const fd of descriptors) {
      observe(`fd/${fd}`, () => readlinkSync(`${root}/fd/${fd}`));
    }
    observe('cwd', () => readlinkSync(`${root}/cwd`));
  } else if (process.platform === 'darwin') {
    const options = { encoding: 'utf8', timeout: 1_000 } as const;
    observe('ps', () =>
      execFileSync('/bin/ps', ['-M', '-p', String(pid), '-o', 'pid,state,wchan,comm'], options),
    );
    observe('lsof', () =>
      execFileSync('/usr/sbin/lsof', ['-b', '-nP', '-a', '-p', String(pid), '-Ffn'], options),
    );
  } else {
    observations.push({
      source: 'kernel',
      unavailable: `unsupported platform: ${process.platform}`,
    });
  }
  return observations;
}
