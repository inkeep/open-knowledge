import { describe, expect, test } from 'vitest';
import { brainUsageAt } from '@/lib/brain-usage.test-helper';
import { spaceSegments, storageItemRows } from './brain-storage-view';

describe('storageItemRows', () => {
  test('a documents row links to the file it measures', () => {
    const [row] = storageItemRows('documents', [
      { id: 'doc', path: 'beta.md.md', size: 10, historyBytes: 2 },
    ]);
    expect(row?.hash).toBe('#/beta.md.md');
  });

  test('a row counts the file with its history', () => {
    const [row] = storageItemRows('assets', [
      { id: 'asset', path: 'assets/demo.mp4', size: 800, historyBytes: 100 },
    ]);
    expect(row?.bytes).toBe(900);
  });
});

describe('spaceSegments', () => {
  test('other is what the database holds beyond documents, history and trash', () => {
    const segments = spaceSegments(
      brainUsageAt({
        databaseStorage: 1_000,
        documentStorage: 300,
        historyStorage: 200,
        trashStorage: 100,
      }),
    );
    expect(segments.map(({ key, bytes }) => [key, bytes])).toEqual([
      ['files', 300],
      ['history', 200],
      ['trash', 100],
      ['other', 400],
    ]);
  });

  test('a database not counted yet leaves other at 0 beside documents already counted', () => {
    const segments = spaceSegments(brainUsageAt({ documentStorage: 300 }));
    expect(segments.map(({ key, bytes }) => [key, bytes])).toEqual([
      ['files', 300],
      ['history', 0],
      ['trash', 0],
      ['other', 0],
    ]);
  });
});
