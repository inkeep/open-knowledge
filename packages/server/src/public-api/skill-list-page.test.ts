import { PAGE_CURSOR_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { skillNamePage } from './skill-list-page.ts';

function walk(brainId: string, names: () => readonly string[], limit: number) {
  const pages: (readonly string[])[] = [];
  const issued = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = skillNamePage(brainId, names(), { cursor, limit });
    pages.push(page.names);
    if (page.nextCursor !== null) {
      expect(page.nextCursor.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
      expect(issued.has(page.nextCursor), 'a page repeated its cursor').toBe(false);
      issued.add(page.nextCursor);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

const NOT_ISSUED = { problem: { status: 400, type: 'urn:openknowledge:error:invalid-request' } };

describe('the brain skill list pages', () => {
  test('walk every name once, in UTF-16 code unit order, without duplicate names', () => {
    expect(walk('brain-1', () => ['zeta', 'Alpha', 'alpha', 'beta', 'beta', 'éclair'], 2)).toEqual([
      ['Alpha', 'alpha'],
      ['beta', 'zeta'],
      ['éclair'],
    ]);
  });

  test('answer one last page with no cursor when every name fits, and an empty brain with none', () => {
    expect(skillNamePage('brain-1', ['b', 'a'], { limit: 50 })).toEqual({
      names: ['a', 'b'],
      nextCursor: null,
      totalCount: 2,
    });
    expect(skillNamePage('brain-1', [], { limit: 50 })).toEqual({
      names: [],
      nextCursor: null,
      totalCount: 0,
    });
  });

  test('resume after the last name read when it was removed, and list a name added after it', () => {
    const first = skillNamePage('brain-1', ['a', 'b', 'c', 'd'], { limit: 2 });
    expect(first.names).toEqual(['a', 'b']);
    expect(
      skillNamePage('brain-1', ['a', 'aa', 'c', 'bb', 'd'], {
        cursor: first.nextCursor ?? undefined,
        limit: 50,
      }),
    ).toEqual({ names: ['bb', 'c', 'd'], nextCursor: null, totalCount: 5 });
  });

  test('keep the cursor within the shared length for a name too long to carry whole', () => {
    const long = (tail: string) => `${'x'.repeat(240)}${tail}`;
    const names = [long('a'), long('b'), long('c'), 'zz'];
    expect(walk('brain-1', () => names, 1)).toEqual([
      [long('a')],
      [long('b')],
      [long('c')],
      ['zz'],
    ]);
  });

  test('leave out the names starting with the carried part of a long name removed between pages, and repeat none', () => {
    const long = (tail: string) => `${'x'.repeat(240)}${tail}`;
    const first = skillNamePage('brain-1', [long('a'), long('b'), long('c'), 'zz'], { limit: 2 });
    expect(first.names).toEqual([long('a'), long('b')]);
    expect(
      skillNamePage('brain-1', [long('a'), long('c'), 'zz'], {
        cursor: first.nextCursor ?? undefined,
        limit: 50,
      }).names,
    ).toEqual(['zz']);
  });

  test('refuse a cursor issued for another brain, and one this list never issued, with 400', () => {
    const issued = skillNamePage('brain-1', ['a', 'b'], { limit: 1 }).nextCursor ?? undefined;
    expect(issued).toBeDefined();
    expect(
      refusal(() => skillNamePage('brain-2', ['a', 'b'], { cursor: issued, limit: 1 })),
    ).toMatchObject(NOT_ISSUED);
    for (const cursor of ['not-a-cursor', btoa('["a"]'), `${issued}x`])
      expect(
        refusal(() => skillNamePage('brain-1', ['a', 'b'], { cursor, limit: 1 })),
      ).toMatchObject(NOT_ISSUED);
  });
});
