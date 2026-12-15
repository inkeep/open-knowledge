import { describe, expect, test } from 'vitest';
import type { WriteEntity } from '../db/contract.ts';
import { observeLinkTableWrites } from './writes.ts';

const commit = (
  writes: ReturnType<typeof observeLinkTableWrites>,
  ...entities: WriteEntity[]
): void => writes.committed(new Set(entities));

describe('link table write listeners', () => {
  test('hear each commit that declared the link index, and never one that declared only other entities', () => {
    const writes = observeLinkTableWrites();
    let heard = 0;
    const stop = writes.onCommitted(() => {
      heard += 1;
    });
    commit(writes, 'document', 'link-index');
    commit(writes, 'document', 'document-head', 'search-job');
    commit(writes, 'link-index');
    expect(heard).toBe(2);
    stop();
    commit(writes, 'link-index');
    expect(heard).toBe(2);
  });

  test('a failing listener leaves the others and the commit alone', () => {
    const writes = observeLinkTableWrites();
    const heard: string[] = [];
    writes.onCommitted(() => {
      throw new Error('listener failed');
    });
    writes.onCommitted(() => heard.push('second'));
    expect(() => commit(writes, 'link-index')).not.toThrow();
    expect(heard).toEqual(['second']);
  });
});
