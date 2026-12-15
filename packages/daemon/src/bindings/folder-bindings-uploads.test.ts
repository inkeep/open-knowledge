import { describe, expect, onTestFinished, test } from 'vitest';
import { bindAndSettle, makeHarness, URL_A } from './folder-bindings-harness.test-helper.ts';

describe('the folder pending count for uploads the cloud already holds', () => {
  test('an upload the cloud answers as already holding stops counting as pending', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'img/shot.png',
        status: { kind: 'leg-paused', cause: 'rate-limited' },
      },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });

    host.send({
      type: 'event',
      event: {
        kind: 'upload-created',
        relPath: 'img/shot.png',
        reservedPath: 'img/shot.png',
        uploadId: null,
        deduped: true,
      },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });

  test('an upload the cloud starts keeps counting as pending until it settles', async () => {
    const h = makeHarness();
    onTestFinished(() => h.manager.dispose());
    const host = await bindAndSettle(h);

    host.send({
      type: 'event',
      event: {
        kind: 'upload-created',
        relPath: 'img/shot.png',
        reservedPath: 'img/shot.png',
        uploadId: 'upload-1',
        deduped: false,
      },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'syncing', pending: 1 });

    host.send({
      type: 'event',
      event: { kind: 'upload-settled', relPath: 'img/shot.png', finalPath: 'img/shot.png' },
    });
    expect(h.manager.getState(URL_A)).toMatchObject({ phase: 'up-to-date', pending: 0 });
  });
});
