import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { CustodyStore } from './custody-store.ts';
import { fenceUnackedReplicas } from './fence-unacked-replicas.ts';
import { createDaemonLogger } from './logger.ts';

test('a failed fence visibly prevents release while later documents fence independently, then a retry recovers', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-fence-failure-')));
  const custody = CustodyStore.open(join(base, 'custody.db'));
  const logger = createDaemonLogger('fence-test', { level: 'silent' });
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('ws'),
    folder: base,
    identity: { workspaceId: 'ws', serverUrl: 'https://cloud.test/projects/ws', principalId: null },
    logger,
  });
  try {
    gate.finishChecking();
    const unacked = custody.unackedPushesFor('ws');
    unacked.note('a');
    unacked.note('b');
    const read = vi.spyOn(custody, 'readMapping').mockImplementation((key) => {
      if (key.docId === 'a') throw new Error('SQLITE_BUSY');
      return null;
    });
    expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(false);
    expect(unacked.unfenced()).toEqual(['a']);
    expect(unacked.fenced()).toEqual(['b']);
    expect(gate.isOpen()).toBe(false);
    expect(gate.status.holds).toMatchObject([
      { kind: 'state-repair-needed', detail: { cause: 'unacked-replica-fencing' } },
    ]);
    read.mockReturnValue(null);
    expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(true);
    expect(unacked.fenced()).toEqual(['a', 'b']);
    expect(gate.isOpen()).toBe(true);
  } finally {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});

function replicaFixture(update: Uint8Array) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-fence-replica-')));
  const custody = CustodyStore.open(join(base, 'custody.db'));
  const logger = createDaemonLogger('fence-test', { level: 'silent' });
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('ws'),
    folder: base,
    identity: { workspaceId: 'ws', serverUrl: 'https://cloud.test/projects/ws', principalId: null },
    logger,
  });
  gate.finishChecking();
  custody.commit({
    key: { workspaceId: 'ws', docId: 'a' },
    seq: 1,
    replicaUpdate: update,
    baseBytes: new Uint8Array(),
    mapping: { relPath: 'a.md', inode: '1', size: 1, mtimeMs: 1, contentHash: 'a' },
  });
  const unacked = custody.unackedPushesFor('ws');
  unacked.note('a');
  return {
    custody,
    gate,
    logger,
    unacked,
    close() {
      gate.dispose();
      custody.close();
      rmSync(base, { recursive: true, force: true });
      vi.restoreAllMocks();
    },
  };
}

test('damaged replica bytes have no text to capture and are still fenced without a repair hold', () => {
  const fixture = replicaFixture(new Uint8Array([255]));
  const { custody, gate, logger, unacked } = fixture;
  try {
    const capture = vi.spyOn(custody, 'captureFile');
    const report = vi.spyOn(logger, 'error');
    expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(true);
    expect(unacked.fenced()).toEqual(['a']);
    expect(capture).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      { docId: 'a', err: expect.any(Error) },
      expect.stringContaining('could not be decoded'),
    );
    expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(true);
    expect(report).toHaveBeenCalledOnce();
    expect(gate.isOpen()).toBe(true);
  } finally {
    fixture.close();
  }
});

test.each(['capture', 'fence'] as const)(
  'a real %s failure keeps the replica unfenced for retry',
  (failure) => {
    const document = new Y.Doc();
    document.getText('source').insert(0, 'unsent text');
    const fixture = replicaFixture(Y.encodeStateAsUpdate(document));
    document.destroy();
    const { custody, gate, logger, unacked } = fixture;
    try {
      const fail = () => {
        throw new Error('SQLITE_IOERR');
      };
      if (failure === 'capture') vi.spyOn(custody, 'captureFile').mockImplementationOnce(fail);
      else vi.spyOn(unacked, 'fence').mockImplementationOnce(fail);
      expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(false);
      expect(unacked.unfenced()).toEqual(['a']);
      expect(gate.isOpen()).toBe(false);
      expect(fenceUnackedReplicas('ws', custody, unacked, gate, logger)).toBe(true);
      expect(unacked.fenced()).toEqual(['a']);
      expect(gate.isOpen()).toBe(true);
    } finally {
      fixture.close();
    }
  },
);
