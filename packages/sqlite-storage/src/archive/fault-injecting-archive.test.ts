import { describe, expect, test } from 'vitest';
import {
  describeArchiveContract,
  patternBytes,
  segmentKey,
} from './archive-contract.test-helper.ts';
import { FaultInjectingArchive } from './fault-injecting-archive.ts';
import { MemoryArchive } from './memory-archive.test-helper.ts';

describeArchiveContract('the fault-injecting archive with no fault armed', async () => ({
  archive: new FaultInjectingArchive(new MemoryArchive()),
  dispose: async () => undefined,
}));

const METADATA = { 'logical-digest': 'ab12', 'digest-version': '1' };

function faultyOverMemory() {
  const inner = new MemoryArchive();
  return { inner, faulty: new FaultInjectingArchive(inner) };
}

describe('injected archive faults', () => {
  test('the next N calls answer unavailable without reaching the archive, then calls pass through', async () => {
    const { inner, faulty } = faultyOverMemory();
    const key = segmentKey();
    faulty.failNext(2);

    expect(await faulty.put(key, patternBytes(1, 8), METADATA)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await faulty.head(key)).toEqual({ ok: false, reason: 'unavailable' });

    expect(await faulty.get(key)).toEqual({ ok: false, reason: 'not-found' });
    expect(await inner.head(key)).toEqual({ ok: false, reason: 'not-found' });
    expect(await faulty.put(key, patternBytes(1, 8), METADATA)).toEqual({ ok: true });
  });

  test('a held put reaches the archive only once released, and holds no other put', async () => {
    const { inner, faulty } = faultyOverMemory();
    const heldKey = segmentKey();
    const freeKey = segmentKey();
    const hold = faulty.holdNextPut();

    const held = faulty.put(heldKey, patternBytes(2, 8), METADATA);
    await hold.arrived;
    expect(await faulty.put(freeKey, patternBytes(3, 8), METADATA)).toEqual({ ok: true });
    expect(await inner.head(heldKey)).toEqual({ ok: false, reason: 'not-found' });

    hold.release();

    expect(await held).toEqual({ ok: true });
    expect(await inner.get(heldKey)).toEqual({
      ok: true,
      bytes: patternBytes(2, 8),
      size: 8,
      metadata: METADATA,
      sha256: null,
    });
  });

  test('a put that lands and then times out answers unavailable, and its retry finds the stored object', async () => {
    const { inner, faulty } = faultyOverMemory();
    const key = segmentKey();
    faulty.landNextPutThenTimeOut();

    expect(await faulty.put(key, patternBytes(4, 16), METADATA)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await inner.get(key)).toEqual({
      ok: true,
      bytes: patternBytes(4, 16),
      size: 16,
      metadata: METADATA,
      sha256: null,
    });

    expect(await faulty.put(key, patternBytes(4, 16), METADATA)).toEqual({
      ok: false,
      reason: 'already-exists',
    });
  });
});
