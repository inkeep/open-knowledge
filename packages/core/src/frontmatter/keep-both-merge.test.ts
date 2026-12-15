import { describe, expect, test } from 'vitest';
import { mergeFrontmatterKeepingBoth } from './keep-both-merge.ts';

const base = '---\ntitle: Plan\nstatus: draft\n---\n';

describe('mergeFrontmatterKeepingBoth', () => {
  test('a key the incoming side added lands after the local keys', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\nstatus: draft\n---\n',
        '---\ntitle: Plan\nstatus: draft\nowner: sam\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\nstatus: draft\nowner: sam\n---\n', keptAside: '' });
  });

  test('a key the incoming side removed is removed when the local side left it alone', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\nstatus: draft\n---\n',
        '---\ntitle: Plan\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\n---\n', keptAside: '' });
  });

  test('a key one side removed and the other changed keeps the change', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        base,
        '---\ntitle: Plan v2\n---\n',
        '---\ntitle: Plan\nstatus: final\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Plan v2\nstatus: final\n---\n', keptAside: '' });
  });

  test('a nested value travels with its key', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        '---\ntitle: Plan\nmeta:\n  a: 1\n---\n',
        '---\ntitle: Mine\nmeta:\n  a: 1\n---\n',
        '---\ntitle: Plan\nmeta:\n  a: 2\n  b: 3\n---\n',
      ),
    ).toEqual({ fenced: '---\ntitle: Mine\nmeta:\n  a: 2\n  b: 3\n---\n', keptAside: '' });
  });

  test('properties the incoming side added to a document without any take their region', () => {
    expect(mergeFrontmatterKeepingBoth('', '', '---\ntitle: New\n---\n')).toEqual({
      fenced: '---\ntitle: New\n---\n',
      keptAside: '',
    });
  });

  test('a document both sides gave properties merges them into one region', () => {
    expect(
      mergeFrontmatterKeepingBoth('', '---\ntitle: Mine\n---\n', '---\nowner: sam\n---\n'),
    ).toEqual({ fenced: '---\ntitle: Mine\nowner: sam\n---\n', keptAside: '' });
  });

  test('a merge that would leave an alias without its anchor keeps the local region and sets the incoming one aside', () => {
    expect(
      mergeFrontmatterKeepingBoth(
        '---\na: &x 1\nb: 2\n---\n',
        '---\nb: 2\n---\n',
        '---\na: &x 1\nb: 2\nc: *x\n---\n',
      ),
    ).toEqual({ fenced: '---\nb: 2\n---\n', keptAside: 'a: &x 1\nb: 2\nc: *x\n' });
  });
});
