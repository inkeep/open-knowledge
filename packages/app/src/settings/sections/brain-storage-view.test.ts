import { describe, expect, test } from 'vitest';
import { storageItemRows } from './brain-storage-view';

describe('storageItemRows', () => {
  test('a documents row links to the file it measures', () => {
    const [row] = storageItemRows('documents', [
      { path: 'beta.md.md', bytes: 10, historyBytes: 2 },
    ]);
    expect(row?.hash).toBe('#/beta.md.md');
  });
});
