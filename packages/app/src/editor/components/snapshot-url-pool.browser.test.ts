import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  __liveSnapshotUrlCount,
  __resetSnapshotUrlPoolForTests,
  MAX_LIVE_SNAPSHOT_URLS,
  releaseSnapshotUrl,
  retainSnapshotUrl,
} from './snapshot-url-pool.ts';

function snapshotUrl(shown = false): string {
  const url = URL.createObjectURL(new Blob(['snapshot']));
  onTestFinished(() => URL.revokeObjectURL(url));
  if (shown) {
    const image = document.createElement('img');
    image.src = url;
    document.body.append(image);
    onTestFinished(() => image.remove());
  }
  return url;
}

afterEach(__resetSnapshotUrlPoolForTests);

describe('snapshot-url-pool', () => {
  test('past the cap, the oldest orphan is revoked', async () => {
    const oldest = snapshotUrl();
    await expect(fetch(oldest).then((response) => response.text())).resolves.toBe('snapshot');
    retainSnapshotUrl(oldest);
    for (let i = 0; i < MAX_LIVE_SNAPSHOT_URLS; i++) {
      retainSnapshotUrl(snapshotUrl());
    }

    await expect(fetch(oldest)).rejects.toThrow(TypeError);
    expect(__liveSnapshotUrlCount()).toBe(MAX_LIVE_SNAPSHOT_URLS);
  });

  test('a DOM-bound URL at the head is requeued, not revoked', async () => {
    const shown = snapshotUrl(true);
    const oldestOrphan = snapshotUrl();
    retainSnapshotUrl(shown);
    retainSnapshotUrl(oldestOrphan);
    for (let i = 1; i < MAX_LIVE_SNAPSHOT_URLS; i++) {
      retainSnapshotUrl(snapshotUrl());
    }

    await expect(fetch(shown).then((response) => response.text())).resolves.toBe('snapshot');
    await expect(fetch(oldestOrphan)).rejects.toThrow(TypeError);
  });

  test('a fully DOM-bound pool grows instead of revoking anything', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    onTestFinished(() => revoke.mockRestore());
    for (let i = 0; i <= MAX_LIVE_SNAPSHOT_URLS; i++) {
      retainSnapshotUrl(snapshotUrl(true));
    }

    expect(revoke).not.toHaveBeenCalled();
    expect(__liveSnapshotUrlCount()).toBe(MAX_LIVE_SNAPSHOT_URLS + 1);
  });

  test('release removes the entry and revokes immediately', async () => {
    const url = snapshotUrl();
    await expect(fetch(url).then((response) => response.text())).resolves.toBe('snapshot');
    retainSnapshotUrl(url);
    releaseSnapshotUrl(url);

    expect(__liveSnapshotUrlCount()).toBe(0);
    await expect(fetch(url)).rejects.toThrow(TypeError);
  });
});
