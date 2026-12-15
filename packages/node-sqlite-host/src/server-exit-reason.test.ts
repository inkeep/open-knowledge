import { getLogger } from '@inkeep/openknowledge-server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

function captureShutdownRecords() {
  const info = vi.spyOn(getLogger('node-brain-shell'), 'info');
  onTestFinished(() => info.mockRestore());
  return () =>
    info.mock.calls
      .filter(
        ([, message]) => typeof message === 'string' && message.includes('shutdown initiated'),
      )
      .map(([payload]) => payload as Record<string, unknown>);
}

describe('server exit reason', () => {
  test('an external signal teardown records the reason', async () => {
    const sandbox = await makeFolderHostSandbox({}, 'ok-exit-reason-');
    try {
      const host = await sandbox.start();
      const records = captureShutdownRecords();
      await host.close('external-signal', { signal: 'SIGTERM' });
      expect(records()).toEqual([
        expect.objectContaining({ reason: 'external-signal', signal: 'SIGTERM', pid: process.pid }),
      ]);
    } finally {
      await sandbox.close();
    }
  }, 60_000);

  test('an idle shutdown records a different reason than an external stop', async () => {
    const sandbox = await makeFolderHostSandbox({}, 'ok-exit-reason-idle-');
    try {
      const host = await sandbox.start();
      const records = captureShutdownRecords();
      await host.close('idle-shutdown');
      expect(records()).toEqual([expect.objectContaining({ reason: 'idle-shutdown' })]);
    } finally {
      await sandbox.close();
    }
  }, 60_000);

  test('an unattributed teardown is recorded as unspecified, not as a stop', async () => {
    const sandbox = await makeFolderHostSandbox({}, 'ok-exit-reason-plain-');
    try {
      const host = await sandbox.start();
      const records = captureShutdownRecords();
      await host.close();
      expect(records()).toEqual([expect.objectContaining({ reason: 'unspecified' })]);
    } finally {
      await sandbox.close();
    }
  }, 60_000);
});
