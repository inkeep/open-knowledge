import { describe, expect, test } from 'vitest';
import { BrainBusyError } from './brain-work-budget.ts';
import {
  createPageOverTextSibling,
  type TextSiblingAnswer,
  textSiblingReleaseOf,
} from './page-create-over-text-sibling.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocCreateResult, DocFileSuffix } from './storage/providers.ts';

const CREATED_ID = parseDocId('00000000-0000-4000-8000-000000000001');

function catalog(
  textDocuments: readonly string[],
  contended?: Extract<TextSiblingAnswer<{ readonly ok: true }>, { readonly ok: false }>,
) {
  const live = new Map<string, DocFileSuffix>(textDocuments.map((name) => [name, '']));
  const released: string[] = [];
  return {
    released,
    live,
    create: async (name: string, suffix: DocFileSuffix): Promise<DocCreateResult> => {
      const existing = live.get(name);
      if (existing !== undefined)
        return { ok: false, reason: existing === suffix ? 'duplicate' : 'name-collision' };
      live.set(name, suffix);
      return { ok: true, id: CREATED_ID, name };
    },
    release: async (pagePath: string): Promise<TextSiblingAnswer<{ readonly ok: true }>> => {
      released.push(pagePath);
      if (contended !== undefined) return contended;
      const sibling = pagePath.replace(/\.mdx?$/, '');
      if (live.get(sibling) !== '') return { ok: false, reason: 'not-found' };
      live.delete(sibling);
      return { ok: true };
    },
  };
}

describe('creating a page whose name a text document holds', () => {
  test('the text sibling is released and the page is created', async () => {
    const store = catalog(['README', 'test.py']);
    const create = createPageOverTextSibling(store.create, store.release);

    expect(await create('README', '.md')).toEqual({ ok: true, id: CREATED_ID, name: 'README' });
    expect(await create('test.py', '.mdx')).toMatchObject({ ok: true, name: 'test.py' });
    expect(store.released).toEqual(['README.md', 'test.py.mdx']);
    expect(store.live).toEqual(
      new Map([
        ['README', '.md'],
        ['test.py', '.mdx'],
      ]),
    );
  });

  test('a page created without a clash releases nothing', async () => {
    const store = catalog(['README']);
    const create = createPageOverTextSibling(store.create, store.release);

    expect(await create('notes', '.md')).toMatchObject({ ok: true, name: 'notes' });
    expect(store.released).toEqual([]);
  });

  test('a clash nothing releases keeps the original refusal', async () => {
    const store = catalog([]);
    store.live.set('guide', '.md');
    const create = createPageOverTextSibling(store.create, store.release);

    expect(await create('guide', '.md')).toEqual({ ok: false, reason: 'duplicate' });
    expect(await create('guide', '.mdx')).toEqual({ ok: false, reason: 'name-collision' });
    expect(store.live.get('guide')).toBe('.md');
  });

  test.each(['busy', 'changed'] as const)(
    'a text sibling that is %s answers a retryable busy refusal and keeps both names as they were',
    async (reason) => {
      const store = catalog(['README'], { ok: false, reason });
      const create = createPageOverTextSibling(store.create, store.release);

      const refusal = await create('README', '.md').catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BrainBusyError);
      expect(refusal).toMatchObject({ reason: 'document-settling', retryAfterSeconds: 1 });
      expect(store.released).toEqual(['README.md']);
      expect(store.live).toEqual(new Map([['README', '']]));
    },
  );

  test('a text sibling whose release is refused keeps the original refusal', async () => {
    const store = catalog(['README'], { ok: false, reason: 'refused' });
    const create = createPageOverTextSibling(store.create, store.release);

    expect(await create('README', '.md')).toEqual({ ok: false, reason: 'name-collision' });
    expect(store.live).toEqual(new Map([['README', '']]));
  });

  test('creating a text document never releases a sibling', async () => {
    const store = catalog(['README']);
    const create = createPageOverTextSibling(store.create, store.release);

    expect(await create('README', '')).toEqual({ ok: false, reason: 'duplicate' });
    expect(store.released).toEqual([]);
  });

  test('a local file sync that releases the text sibling lets the page take its name', async () => {
    const store = catalog(['README']);
    const releaseLocal = async (pagePath: string) => (await store.release(pagePath)).ok;
    const create = createPageOverTextSibling(store.create, textSiblingReleaseOf(releaseLocal));

    expect(await create('README', '.md')).toEqual({ ok: true, id: CREATED_ID, name: 'README' });
    expect(store.live).toEqual(new Map([['README', '.md']]));
  });

  test('a local file sync that finds no text sibling to release keeps the original refusal', async () => {
    const store = catalog([]);
    store.live.set('README', '.mdx');
    const create = createPageOverTextSibling(
      store.create,
      textSiblingReleaseOf(async () => false),
    );

    expect(await create('README', '.md')).toEqual({ ok: false, reason: 'name-collision' });
    expect(store.live).toEqual(new Map([['README', '.mdx']]));
  });
});
