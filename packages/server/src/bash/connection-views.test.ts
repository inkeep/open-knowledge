import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { DUPLICATE_WINDOW_MS } from '../storage/providers.ts';
import { ConnectionViews } from './connection-views.ts';

describe('ConnectionViews', () => {
  test('a connection keeps the version it saw for the window, then forgets it', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);

    now += DUPLICATE_WINDOW_MS - 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-b', storedDocumentPath('plan.md'))).toBeUndefined();

    now += 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toBeUndefined();
  });

  test('a later view of the same document replaces the earlier one', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });
  });

  test('an older view remembered last keeps the newer version, a new epoch replaces it', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });

    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e2', seq: 1 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e2',
      seq: 1,
    });
  });

  test('one call records every versioned document and expires other connections', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('old.md'), version: { epoch: 'e1', seq: 1 } },
    ]);

    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes.md'), version: { epoch: 'e2', seq: 9 } },
      { documentPath: storedDocumentPath('unversioned.md'), version: undefined },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toEqual({
      epoch: 'e2',
      seq: 9,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('unversioned.md'))).toBeUndefined();
    now -= DUPLICATE_WINDOW_MS;
    expect(views.lastSeen('conn-b', storedDocumentPath('old.md'))).toBeUndefined();
  });

  test('a connection lists exactly the views a walk over every page would find, without walking pages', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('expired.md'), version: { epoch: 'e1', seq: 1 } },
    ]);
    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes/deep.md'), version: { epoch: 'e2', seq: 9 } },
    ]);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('other.md'), version: { epoch: 'e1', seq: 2 } },
    ]);
    const pages = ['plan.md', 'notes/deep.md', 'expired.md', 'other.md', 'unseen.md'].map(
      storedDocumentPath,
    );
    const walked = pages.flatMap((documentPath) => {
      const version = views.lastSeen('conn-a', documentPath);
      return version === undefined ? [] : [{ documentPath, version }];
    });

    expect(views.seenBy('conn-a')).toEqual(expect.arrayContaining(walked));
    expect(views.seenBy('conn-a')).toHaveLength(walked.length);
    expect(views.seenBy('conn-none')).toEqual([]);
  });
});
