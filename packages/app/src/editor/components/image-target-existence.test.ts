import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { classifyImageTargetExistence, loneFileImageSelection } from './image-target-existence';

describe('classifyImageTargetExistence', () => {
  test('server-absolute src present in the referenced-asset set is exists', () => {
    const state = classifyImageTargetExistence(
      '/images/cat.png',
      '',
      new Set(['images/cat.png']),
      undefined,
    );
    expect(state).toBe('exists');
  });

  test('server-absolute src present only in the tracked-file set is exists', () => {
    const state = classifyImageTargetExistence(
      '/pics/loose.png',
      '',
      new Set(),
      new Set(['pics/loose.png']),
    );
    expect(state).toBe('exists');
  });

  test('brain-local src in neither partition is missing', () => {
    const state = classifyImageTargetExistence(
      '/images/ghost.png',
      '',
      new Set(['images/cat.png']),
      new Set(['data/example.csv']),
    );
    expect(state).toBe('missing');
  });

  test('existence matches by NFC and file-name case while parent folder case stays significant', () => {
    const assets = createTargetNamespace('file', ['images/cat.png', 'images/Cafe\u0301.png']);
    expect(classifyImageTargetExistence('/images/Cat.PNG', '', assets, undefined)).toBe('exists');
    expect(classifyImageTargetExistence('/Images/cat.png', '', assets, undefined)).toBe('missing');
    expect(classifyImageTargetExistence('/images/Caf\u00e9.png', '', assets, undefined)).toBe(
      'exists',
    );
    expect(
      classifyImageTargetExistence(
        '/images/Cafe\u0301.png',
        '',
        createTargetNamespace('file', ['images/Caf\u00e9.png']),
        undefined,
      ),
    ).toBe('exists');
  });

  test('external URL is unknown — absence from the inventory proves nothing', () => {
    expect(
      classifyImageTargetExistence('https://cdn.example.com/a.png', '', new Set(), new Set()),
    ).toBe('unknown');
  });

  test('protocol-relative src is unknown', () => {
    expect(classifyImageTargetExistence('//host/a.png', '', new Set(), new Set())).toBe('unknown');
  });

  test('anchor-only src is unknown', () => {
    expect(classifyImageTargetExistence('#section', '', new Set(), new Set())).toBe('unknown');
  });

  test('traversal escape past the content root is unknown, not missing', () => {
    expect(classifyImageTargetExistence('../../../etc/passwd.png', '', new Set(), new Set())).toBe(
      'unknown',
    );
  });

  test('a doc-relative src resolves against the source doc directory', () => {
    expect(
      classifyImageTargetExistence(
        './cat.png',
        'folder/note',
        new Set(['folder/cat.png']),
        undefined,
      ),
    ).toBe('exists');
    expect(
      classifyImageTargetExistence(
        './ghost.png',
        'folder/note',
        new Set(['folder/cat.png']),
        undefined,
      ),
    ).toBe('missing');
  });

  test('a host that supplies no listing at all answers unknown, so the image is not hidden', () => {
    expect(classifyImageTargetExistence('/images/cat.png', '', undefined, undefined)).toBe(
      'unknown',
    );
  });

  test('a settled empty listing is a listing, so an unresolved src is missing rather than unknown', () => {
    expect(classifyImageTargetExistence('/assets/sha256-abc.png', '', new Set(), new Set())).toBe(
      'missing',
    );
    expect(classifyImageTargetExistence('/images/ghost.png', '', new Set(), undefined)).toBe(
      'missing',
    );
  });

  test('one populated partition beside an empty one still reports a miss as missing', () => {
    expect(
      classifyImageTargetExistence('/assets/ghost.png', '', new Set(['assets/cat.png']), new Set()),
    ).toBe('missing');
    expect(
      classifyImageTargetExistence(
        '/assets/ghost.png',
        '',
        new Set(),
        new Set(['data/example.csv']),
      ),
    ).toBe('missing');
  });

  test('a missing path a page change just brought in is unknown, not missing', () => {
    const state = classifyImageTargetExistence(
      '/assets/fresh.png',
      '',
      new Set(['images/cat.png']),
      undefined,
      true,
    );
    expect(state).toBe('unknown');
  });

  test('a listed path stays exists however it arrived', () => {
    const state = classifyImageTargetExistence(
      '/images/Cat.PNG',
      '',
      createTargetNamespace('file', ['images/cat.png']),
      undefined,
      true,
    );
    expect(state).toBe('exists');
  });

  test('an image src in the other normalization of a stored asset exists', () => {
    const assets = createTargetNamespace('file', ['media/Cafe\u0301.png']);
    const files = createTargetNamespace('file', ['media/Zo\u00eb.png']);
    expect(classifyImageTargetExistence('/media/Caf%C3%A9.png', '', assets, files)).toBe('exists');
    expect(classifyImageTargetExistence('/media/Zoe%CC%88.png', '', assets, files)).toBe('exists');
    expect(classifyImageTargetExistence('../media/Caf%C3%A9.png', 'sub/Rel', assets, files)).toBe(
      'exists',
    );
  });
});

describe('loneFileImageSelection', () => {
  const origin = 'https://editor.invalid';

  test.each(['api', 'v1'])('keeps the /%s/ route outside single-file image selection', (name) => {
    const path = `/${name}/fixture.png`;
    expect(loneFileImageSelection(origin, path, undefined)).toBeUndefined();
    const select = loneFileImageSelection(origin, undefined, `/drafts/fixture.png 1x, ${path} 2x`);
    expect(select?.(`${origin}/drafts/fixture.png`)?.path).toBe('drafts/fixture.png');
    expect(select?.(`${origin}${path}`)).toBeUndefined();
  });

  test.each(['api', 'v1'])(
    'selects a nested image under a percent-encoded %s folder as the file the host serves',
    (name) => {
      const encodedName = `%${name.charCodeAt(0).toString(16)}${name.slice(1)}`;
      const select = loneFileImageSelection(origin, `/${encodedName}/fixture.png`, undefined);
      expect(select?.(`${origin}/${encodedName}/fixture.png`)?.path).toBe(`${name}/fixture.png`);
    },
  );
});
