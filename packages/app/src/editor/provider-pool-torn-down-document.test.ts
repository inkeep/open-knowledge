import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { ProviderPool } from './provider-pool.test-helper';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;
afterAll(() => setFlagsFromString('--no-expose-gc'));

let pool: ProviderPool | undefined;

afterEach(() => {
  pool?.dispose();
  pool = undefined;
});

interface OpenedPage {
  readonly provider: HocuspocusProvider;
  readonly document: WeakRef<object>;
}

function openPage(target: ProviderPool, documentPath: string): OpenedPage {
  const entry = target.open(documentPath);
  if (!entry) throw new Error(`expected the pool to open ${documentPath}`);
  return { provider: entry.provider, document: new WeakRef(entry.provider.document) };
}

function openPages(target: ProviderPool, documentPaths: readonly string[]): void {
  for (const documentPath of documentPaths) openPage(target, documentPath);
}

async function collectAfterTurns(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    collectGarbage();
  }
}

describe('a page the provider pool has torn down', () => {
  test('is collected once nothing outside the pool holds its provider', async () => {
    pool = new ProviderPool(2, 'ws://localhost:1/collab');
    const evicted = openPage(pool, 'evicted-unheld').document;
    openPages(pool, ['kept-1', 'kept-2']);
    expect(pool.entries.has('evicted-unheld')).toBe(false);

    await collectAfterTurns();

    expect(evicted.deref()).toBeUndefined();
  });

  test('is collected while a holder still keeps the provider published for it before eviction', async () => {
    pool = new ProviderPool(2, 'ws://localhost:1/collab');
    const evicted = openPage(pool, 'evicted-held');
    const heldProvider: HocuspocusProvider[] = [evicted.provider];
    openPages(pool, ['kept-1', 'kept-2']);
    expect(pool.entries.has('evicted-held')).toBe(false);

    await collectAfterTurns();

    expect(evicted.document.deref()).toBeUndefined();
    expect(heldProvider).toHaveLength(1);
  });

  test('is collected while a holder still keeps the provider of a page the pool closed', async () => {
    pool = new ProviderPool(3, 'ws://localhost:1/collab');
    const closed = openPage(pool, 'closed-held');
    const heldProvider: HocuspocusProvider[] = [closed.provider];
    pool.close('closed-held');
    expect(pool.entries.has('closed-held')).toBe(false);

    await collectAfterTurns();

    expect(closed.document.deref()).toBeUndefined();
    expect(heldProvider).toHaveLength(1);
  });
});
