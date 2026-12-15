import { describe, expect, test } from 'vitest';
import { type LinkStore, MAX_LINK_HOPS, resolveLinkPath } from './link-resolution.ts';

function store(links: Record<string, string>, entries: readonly string[]): LinkStore {
  const existing = new Set(entries);
  return {
    linkTarget: (path) => links[path],
    exists: (path) => path === '' || existing.has(path) || path in links,
  };
}

const skills = store({ '.claude/skills': '../.agents/skills', notes: 'docs' }, [
  '.claude',
  '.agents',
  '.agents/skills',
  '.agents/skills/x',
  '.agents/skills/x/SKILL',
  'docs',
]);

describe('resolveLinkPath', () => {
  test('a folder link prefix rewrites to the real path', () => {
    expect(resolveLinkPath(skills, '.claude/skills/x/SKILL')).toEqual({
      kind: 'resolved',
      path: '.agents/skills/x/SKILL',
      viaLink: true,
      hops: 1,
    });
  });

  test('a name that does not exist yet under a linked folder rewrites to the real folder', () => {
    expect(resolveLinkPath(skills, 'notes/new-page')).toEqual({
      kind: 'resolved',
      path: 'docs/new-page',
      viaLink: true,
      hops: 1,
    });
  });

  test('a path with no link resolves to itself with zero hops', () => {
    expect(resolveLinkPath(skills, 'docs/page')).toEqual({
      kind: 'resolved',
      path: 'docs/page',
      viaLink: false,
      hops: 0,
    });
  });

  test('the hop limit is 40', () => {
    expect(MAX_LINK_HOPS).toBe(40);
  });

  function chain(length: number): LinkStore {
    const links: Record<string, string> = {};
    for (let i = 0; i < length; i++) {
      links[`l${i}`] = i === length - 1 ? 'real' : `l${i + 1}`;
    }
    return store(links, ['real']);
  }

  test('a 39-hop chain resolves', () => {
    expect(resolveLinkPath(chain(39), 'l0/page')).toEqual({
      kind: 'resolved',
      path: 'real/page',
      viaLink: true,
      hops: 39,
    });
  });

  test('a 40-hop chain resolves', () => {
    expect(resolveLinkPath(chain(40), 'l0')).toMatchObject({ kind: 'resolved', hops: 40 });
  });

  test('a 41-hop chain is a loop error', () => {
    expect(resolveLinkPath(chain(41), 'l0/page')).toEqual({ kind: 'loop', hops: 41 });
  });

  test('a two-link loop is a loop error', () => {
    expect(resolveLinkPath(store({ a: 'b', b: 'a' }, []), 'a/page')).toMatchObject({
      kind: 'loop',
    });
  });

  test('a self link is a loop error', () => {
    expect(resolveLinkPath(store({ a: 'a' }, []), 'a')).toMatchObject({ kind: 'loop' });
  });

  describe('final segment', () => {
    const pages = store({ 'docs/alias': 'page', notes: 'docs' }, ['docs', 'docs/page']);

    test('nofollow returns the link path itself', () => {
      expect(resolveLinkPath(pages, 'docs/alias', { final: 'nofollow' })).toEqual({
        kind: 'resolved',
        path: 'docs/alias',
        viaLink: false,
        hops: 0,
      });
    });

    test('follow returns the target path', () => {
      expect(resolveLinkPath(pages, 'docs/alias', { final: 'follow' })).toEqual({
        kind: 'resolved',
        path: 'docs/page',
        viaLink: true,
        hops: 1,
      });
    });

    test('follow is the default', () => {
      expect(resolveLinkPath(pages, 'docs/alias')).toMatchObject({ path: 'docs/page' });
    });

    test('nofollow still follows intermediate links', () => {
      expect(resolveLinkPath(pages, 'notes/alias', { final: 'nofollow' })).toEqual({
        kind: 'resolved',
        path: 'docs/alias',
        viaLink: true,
        hops: 1,
      });
    });
  });

  describe('targets', () => {
    test('a relative target resolves against the link parent folder', () => {
      const nested = store({ 'a/b/link': '../c/d' }, ['a', 'a/b', 'a/c', 'a/c/d']);
      expect(resolveLinkPath(nested, 'a/b/link/e')).toMatchObject({
        kind: 'resolved',
        path: 'a/c/d/e',
      });
    });

    test('a target leaving the project root is outside-project', () => {
      const escaping = store({ 'a/link': '../../outside' }, ['a']);
      expect(resolveLinkPath(escaping, 'a/link/page')).toEqual({
        kind: 'outside-project',
        hops: 1,
      });
    });

    test('a target that climbs out and back in stays inside the project', () => {
      const inside = store({ 'a/link': '../b' }, ['a', 'b']);
      expect(resolveLinkPath(inside, 'a/link')).toMatchObject({ kind: 'resolved', path: 'b' });
    });

    test('a missing target is dangling with the unresolved real path', () => {
      const broken = store({ notes: 'gone/docs' }, []);
      expect(resolveLinkPath(broken, 'notes/page')).toEqual({
        kind: 'dangling',
        path: 'gone/docs/page',
        hops: 1,
      });
    });

    test('a link whose target is itself a missing name is dangling when followed', () => {
      const broken = store({ alias: 'missing' }, []);
      expect(resolveLinkPath(broken, 'alias')).toEqual({
        kind: 'dangling',
        path: 'missing',
        hops: 1,
      });
    });

    test('a dangling link is its own resolved path under nofollow', () => {
      const broken = store({ alias: 'missing' }, []);
      expect(resolveLinkPath(broken, 'alias', { final: 'nofollow' })).toMatchObject({
        kind: 'resolved',
        path: 'alias',
      });
    });
  });
});
