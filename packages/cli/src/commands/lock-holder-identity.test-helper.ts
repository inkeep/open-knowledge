import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProcessStart } from '@inkeep/openknowledge-server';
import { inspectLock, type LockState } from './lock-state.ts';

export const HOLDER_PID = 4242;
export const HOLDER_PORT = 52831;
export const HOLDER_STARTED_AT = '2026-04-16T00:00:00Z';
const RECORDED_START_MS = Date.parse(HOLDER_STARTED_AT);
const THIS_MACHINE = 'this-machine';

export type HolderIdentity = 'confirmed' | 'unreadable' | 'mismatch';

const liveHolderStart: Record<HolderIdentity, ProcessStart | null> = {
  confirmed: { startedAtMs: RECORDED_START_MS, clock: 'creation' },
  unreadable: null,
  mismatch: { startedAtMs: RECORDED_START_MS - 60_000, clock: 'creation' },
};

export function inspectHolderLock(lockDir: string, identity: HolderIdentity): LockState {
  writeFileSync(
    join(lockDir, 'server.lock'),
    JSON.stringify({
      pid: HOLDER_PID,
      hostname: 'this-host',
      machineId: THIS_MACHINE,
      port: HOLDER_PORT,
      startedAt: HOLDER_STARTED_AT,
      worktreeRoot: '/brain',
      processStart: { startedAtMs: RECORDED_START_MS },
    }),
  );
  return inspectLock(lockDir, 'server', {
    machineId: THIS_MACHINE,
    host: 'this-host',
    isAlive: (pid) => pid === HOLDER_PID,
    readProcessStart: () => liveHolderStart[identity],
    readBootInstant: () => RECORDED_START_MS - 3_600_000,
  });
}

const unreadableStartRecovery: Partial<Record<NodeJS.Platform, string>> = {
  linux: `Linux reads the process start from /proc/${HOLDER_PID}/stat and /proc/stat; restore read access to /proc and retry. `,
  darwin:
    'macOS reads the process start with ps, and that read failed, as it does inside some sandboxes; retry from a shell where ps can run. ',
};

export function unconfirmedHolderText(
  identity: Exclude<HolderIdentity, 'confirmed'>,
  lockPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const reason =
    identity === 'unreadable'
      ? `Could not read when process ${HOLDER_PID} started, so it cannot be confirmed as the server that wrote ${lockPath}`
      : `Process ${HOLDER_PID} started before the start recorded in ${lockPath}, so it cannot be confirmed as the server that wrote the lock`;
  const recovery = identity === 'unreadable' ? (unreadableStartRecovery[platform] ?? '') : '';
  return `${reason}, and \`openknowledge stop\` will not signal it. ${recovery}Before ending process ${HOLDER_PID} yourself, confirm that it is an OpenKnowledge server.`;
}
