import { CLOUD_FOLDER_REACHABLE_PHASES } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { derivePhase } from './folder-bindings.ts';

const STOPPED = {
  lifecycle: 'exhausted',
  stage: 'ordinary',
  stop: 'attempts',
  identityUncertain: false,
  maxAttempts: 6,
  deadlineAt: 900_000,
} as const;

const runtimes = (reachable: boolean) =>
  [null, 'disk is full'].flatMap((lastError) =>
    [null, 'auth' as const].flatMap((pauseReason) =>
      [false, true].flatMap((held) =>
        [null, { done: 1, total: 2 }, { done: 2, total: 2 }].flatMap((progress) =>
          [false, true].flatMap((hostReady) =>
            [false, true].flatMap((scanSettled) =>
              [0, 3].flatMap((pending) =>
                [
                  [],
                  [{ owner: 'user' as const, reason: 'conflict' as const }],
                  [{ owner: 'user' as const, reason: 'secret-floor' as const }],
                  [{ owner: 'system' as const, reason: 'unreachable' as const }],
                  [{ owner: 'system' as const, reason: 'internal' as const, recovery: STOPPED }],
                ].map((stuck) => ({
                  lastError,
                  pauseReason,
                  held,
                  progress,
                  hostReady,
                  scanSettled,
                  pending,
                  reachable,
                  stuck,
                })),
              ),
            ),
          ),
        ),
      ),
    ),
  );

test('no sync phase a folder reports while the Cloud is unreachable counts as proof that the Cloud is reachable', () => {
  const unreachable = new Set(runtimes(false).map((runtime) => derivePhase(runtime).phase));
  expect([...unreachable].filter((phase) => CLOUD_FOLDER_REACHABLE_PHASES.has(phase))).toEqual([]);
  expect(unreachable).toContain('offline');
});

test('the phases counted as proof that the Cloud is reachable are exactly the ones a folder reports only while it can reach the Cloud', () => {
  const reachable = new Set(runtimes(true).map((runtime) => derivePhase(runtime).phase));
  const unreachable = new Set(runtimes(false).map((runtime) => derivePhase(runtime).phase));
  const onlyWhileReachable = [...reachable].filter((phase) => !unreachable.has(phase));
  expect([...CLOUD_FOLDER_REACHABLE_PHASES].sort()).toEqual(onlyWhileReachable.sort());
});

test('a binding the daemon holds is paused whatever else it reports, and never claims the cloud is reachable', () => {
  const held = runtimes(true).filter((runtime) => runtime.held && runtime.lastError === null);
  expect(held.length).toBeGreaterThan(0);
  expect(new Set(held.map((runtime) => derivePhase(runtime).phase))).toEqual(new Set(['paused']));
  expect(
    held
      .filter((runtime) => runtime.pauseReason === null)
      .every((runtime) => derivePhase(runtime).pauseReason === null),
  ).toBe(true);
});

const settled = {
  lastError: null,
  pauseReason: null,
  hostReady: true,
  scanSettled: true,
  progress: null,
  pending: 0,
  heldPending: 0,
  reachable: true,
} as const;

const CREDENTIALS = { owner: 'user', reason: 'secret-floor' } as const;

test('a folder whose only unsynced files are credentials files it keeps on this computer is up to date', () => {
  expect(derivePhase({ ...settled, stuck: [CREDENTIALS, CREDENTIALS] }).phase).toBe('up-to-date');
});

test('a credentials file kept on this computer neither raises nor hides what else the folder reports', () => {
  expect(
    derivePhase({ ...settled, stuck: [CREDENTIALS, { owner: 'user', reason: 'conflict' }] }).phase,
  ).toBe('needs-attention');
  expect(
    derivePhase({ ...settled, stuck: [CREDENTIALS, { owner: 'system', reason: 'unreachable' }] })
      .phase,
  ).toBe('repairing');
  expect(
    derivePhase({
      ...settled,
      stuck: [CREDENTIALS, { owner: 'system', reason: 'internal', recovery: STOPPED }],
    }).phase,
  ).toBe('needs-attention');
});
