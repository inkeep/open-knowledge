import { describe, expect, it } from 'vitest';
import { createBrainReadAuthority } from './authority.ts';
import type { BrainReadStore } from './store.ts';

function fixture(allowed: () => boolean) {
  const calls: string[] = [];
  const store: BrainReadStore = {
    catalog: async () => {
      calls.push('catalog');
      return { revision: 'r1', entries: [] };
    },
    read: async () => {
      throw new Error('the authority must not serve text');
    },
    metadata: async (ids) => {
      calls.push(`metadata:${ids.join(',')}`);
      return ids.map((documentId) => ({ status: 'not-found' as const, documentId }));
    },
    candidates: async (input) => {
      calls.push('candidates');
      return { revision: input.revision, documentIds: [] };
    },
  };
  const authority = createBrainReadAuthority(store, {
    async authorize() {
      calls.push('authorize');
      if (!allowed()) throw new Error('forbidden');
    },
  });
  return { authority, calls };
}

describe('createBrainReadAuthority', () => {
  it('checks permission before and after each answer', async () => {
    const { authority, calls } = fixture(() => true);
    await authority.metadata(['d']);
    expect(calls).toEqual(['authorize', 'metadata:d', 'authorize']);
  });

  it('answers nothing once permission is gone', async () => {
    let allowed = true;
    const { authority, calls } = fixture(() => allowed);
    allowed = false;
    await expect(authority.metadata(['d'])).rejects.toThrow('forbidden');
    expect(calls).toEqual(['authorize']);
  });

  it('withholds an answer when permission is revoked while it runs', async () => {
    let checks = 0;
    const { authority } = fixture(() => ++checks < 2);
    await expect(authority.metadata(['d'])).rejects.toThrow('forbidden');
  });

  it('exposes the permission check and metadata, and no way to list the brain or read text', async () => {
    const { authority, calls } = fixture(() => true);
    await authority.authorize();
    expect(calls).toEqual(['authorize']);
    expect(Object.keys(authority).sort()).toEqual(['authorize', 'metadata']);
  });
});
