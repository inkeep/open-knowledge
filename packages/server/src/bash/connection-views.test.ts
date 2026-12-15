import { describe, expect, test } from 'vitest';
import { DUPLICATE_WINDOW_MS } from '../storage/providers.ts';
import { ConnectionViews } from './connection-views.ts';

describe('ConnectionViews', () => {
  test('a connection keeps the version it saw for the window, then forgets it', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e1', seq: 3 } }]);

    now += DUPLICATE_WINDOW_MS - 1;
    expect(views.lastSeen('conn-a', 'plan')).toEqual({ epoch: 'e1', seq: 3 });
    expect(views.lastSeen('conn-b', 'plan')).toBeUndefined();

    now += 1;
    expect(views.lastSeen('conn-a', 'plan')).toBeUndefined();
  });

  test('a later view of the same document replaces the earlier one', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e1', seq: 3 } }]);
    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e1', seq: 7 } }]);

    expect(views.lastSeen('conn-a', 'plan')).toEqual({ epoch: 'e1', seq: 7 });
  });

  test('an older view remembered last keeps the newer version, a new epoch replaces it', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e1', seq: 7 } }]);
    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e1', seq: 3 } }]);
    expect(views.lastSeen('conn-a', 'plan')).toEqual({ epoch: 'e1', seq: 7 });

    views.remember('conn-a', [{ docName: 'plan', version: { epoch: 'e2', seq: 1 } }]);
    expect(views.lastSeen('conn-a', 'plan')).toEqual({ epoch: 'e2', seq: 1 });
  });

  test('one call records every versioned document and expires other connections', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-b', [{ docName: 'old', version: { epoch: 'e1', seq: 1 } }]);

    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { docName: 'plan', version: { epoch: 'e1', seq: 3 } },
      { docName: 'notes', version: { epoch: 'e2', seq: 9 } },
      { docName: 'unversioned', version: undefined },
    ]);

    expect(views.lastSeen('conn-a', 'plan')).toEqual({ epoch: 'e1', seq: 3 });
    expect(views.lastSeen('conn-a', 'notes')).toEqual({ epoch: 'e2', seq: 9 });
    expect(views.lastSeen('conn-a', 'unversioned')).toBeUndefined();
    now -= DUPLICATE_WINDOW_MS;
    expect(views.lastSeen('conn-b', 'old')).toBeUndefined();
  });

  test('a connection lists exactly the views a walk over every page would find, without walking pages', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [{ docName: 'expired', version: { epoch: 'e1', seq: 1 } }]);
    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { docName: 'plan', version: { epoch: 'e1', seq: 3 } },
      { docName: 'notes/deep', version: { epoch: 'e2', seq: 9 } },
    ]);
    views.remember('conn-b', [{ docName: 'other', version: { epoch: 'e1', seq: 2 } }]);
    const pages = ['plan', 'notes/deep', 'expired', 'other', 'unseen'];
    const walked = pages.flatMap((docName) => {
      const version = views.lastSeen('conn-a', docName);
      return version === undefined ? [] : [{ docName, version }];
    });

    expect(views.seenBy('conn-a')).toEqual(expect.arrayContaining(walked));
    expect(views.seenBy('conn-a')).toHaveLength(walked.length);
    expect(views.seenBy('conn-none')).toEqual([]);
  });
});
