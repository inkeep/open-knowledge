import { describe, expect, test } from 'vitest';
import { LOCAL_BRAIN_SCOPE, namesLocalBrain, qualifiedName, resolveBrain } from './brain.ts';

const wineAcme = { scope: 'acme', name: 'wine' };
const wineHome = { scope: 'home', name: 'wine' };
const beer = { scope: 'acme', name: 'beer' };

describe('resolveBrain', () => {
  test('a selector equal to a listed brain id resolves to that brain, and an id not in the list is unknown', () => {
    const listed = { id: 'brn_listed', scope: 'acme', name: 'notes' };
    expect(resolveBrain('brn_listed', [listed, beer])).toEqual({ ok: true, project: listed });
    expect(resolveBrain('brn_absent', [listed, beer])).toMatchObject({
      ok: false,
      error: { code: 'unknown-brain' },
    });
  });

  test('a selector that is one brain id and another brain alias resolves to the brain with that id', () => {
    const byId = { id: 'shared-value', scope: 'acme', name: 'notes' };
    const byAlias = { id: 'other', scope: 'acme', name: 'shared-value' };
    expect(resolveBrain('shared-value', [byAlias, byId])).toEqual({ ok: true, project: byId });
  });

  test('a selector equal to the Cloud id a stdio catalog keeps as projectId resolves to that brain', () => {
    const cloud = { id: 'cloud:acme/notes', projectId: 'brn_cloud', scope: 'acme', name: 'notes' };
    expect(resolveBrain('brn_cloud', [cloud, beer])).toEqual({ ok: true, project: cloud });
  });

  test('a unique short name resolves', () => {
    expect(resolveBrain('beer', [wineAcme, beer])).toEqual({ ok: true, project: beer });
  });

  test('a qualified name resolves even when its short name is ambiguous', () => {
    expect(resolveBrain('home/wine', [wineAcme, wineHome, beer])).toEqual({
      ok: true,
      project: wineHome,
    });
  });

  test('a local brain is listed under this-device/', () => {
    expect(qualifiedName({ scope: LOCAL_BRAIN_SCOPE, name: 'wine' })).toBe('this-device/wine');
  });

  test.each(['this-device/wine', 'brains/wine', 'projects/wine'])(
    '%s selects the local brain, never a cloud one',
    (selector) => {
      const local = { scope: LOCAL_BRAIN_SCOPE, name: 'wine' };
      expect(resolveBrain(selector, [wineAcme, local])).toEqual({ ok: true, project: local });
      expect(resolveBrain(selector, [wineAcme])).toMatchObject({
        ok: false,
        error: { code: 'unknown-brain' },
      });
      expect(namesLocalBrain(selector)).toBe(true);
    },
  );

  test('a workspace or an unscoped name does not name a local brain', () => {
    expect(namesLocalBrain('acme/wine')).toBe(false);
    expect(namesLocalBrain('projects2')).toBe(false);
  });

  test('an ambiguous short name fails listing only the candidates, qualified', () => {
    const result = resolveBrain('wine', [beer, wineHome, wineAcme]);
    expect(result).toMatchObject({ ok: false, error: { code: 'ambiguous-brain' } });
    if (result.ok) return;
    expect(result.error.message).toContain('acme/wine, home/wine.');
    expect(result.error.message).not.toContain('acme/beer');
  });

  test.each(['Wine', 'win', 'wine ', 'acme/', '/wine', 'acme/wine/x', 'other/wine'])(
    'nothing near-miss matches: %j',
    (selector) => {
      const result = resolveBrain(selector, [wineAcme, beer]);
      expect(result).toMatchObject({ ok: false, error: { code: 'unknown-brain' } });
      if (result.ok) return;
      expect(result.error.message).toContain('acme/beer, acme/wine.');
    },
  );

  test('omitted resolves to the working-directory brain, never to a default', () => {
    expect(resolveBrain(undefined, [wineAcme, beer], beer)).toEqual({ ok: true, project: beer });
    expect(resolveBrain(undefined, [wineAcme])).toMatchObject({
      ok: false,
      error: { code: 'brain-required' },
    });
  });

  test('with nothing reachable, a named selector fails', () => {
    expect(resolveBrain('wine', [])).toMatchObject({
      ok: false,
      error: { code: 'unknown-brain' },
    });
  });
});
