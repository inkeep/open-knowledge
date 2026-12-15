import { describe, expect, test } from 'vitest';
import {
  acceptedCloudBrainBaseUrls,
  canonicalCloudBrainPath,
  cloudBrainBaseUrl,
  cloudBrainIdOf,
  cloudBrainStorageKey,
  cloudPageAddress,
  currentCloudBrainUrl,
  parseCloudBrainUrl,
} from './cloud-brain-url.ts';

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';

describe('cloudBrainIdOf', () => {
  test('returns a brain id as it is', () => {
    expect(cloudBrainIdOf(UUID)).toBe(UUID);
    expect(cloudBrainIdOf(BRAIN_ID)).toBe(BRAIN_ID);
  });
});

describe('parseCloudBrainUrl', () => {
  test('reads a /brains/ link and an earlier /projects/ link as the same brain, keyed by its /brains/ address', () => {
    for (const root of ['brains', 'projects'])
      expect(parseCloudBrainUrl(`https://ok.example.com/${root}/${UUID}/docs/intro`)).toEqual({
        origin: 'https://ok.example.com',
        projectId: UUID,
        projectUrl: `https://ok.example.com/brains/${UUID}`,
      });
  });

  test('reads a prefixed brain id from a /brains/ or /projects/ link', () => {
    for (const root of ['brains', 'projects'])
      expect(parseCloudBrainUrl(`https://ok.example.com/${root}/${BRAIN_ID}/docs/intro`)).toEqual({
        origin: 'https://ok.example.com',
        projectId: BRAIN_ID,
        projectUrl: `https://ok.example.com/brains/${BRAIN_ID}`,
      });
  });

  test('builds new addresses under /brains/', () => {
    expect(canonicalCloudBrainPath(UUID)).toBe(`/brains/${UUID}`);
  });

  test('accepts a plain https project link', () => {
    expect(parseCloudBrainUrl(`https://ok.example.com/projects/${UUID}`)).toEqual({
      origin: 'https://ok.example.com',
      projectId: UUID,
      projectUrl: `https://ok.example.com/brains/${UUID}`,
    });
  });

  test('keeps an explicit non-default port in the canonical origin', () => {
    expect(parseCloudBrainUrl(`https://ok.example.com:8443/projects/${UUID}`)).toEqual({
      origin: 'https://ok.example.com:8443',
      projectId: UUID,
      projectUrl: `https://ok.example.com:8443/brains/${UUID}`,
    });
  });

  test('strips trailing path segments, query and hash', () => {
    expect(
      parseCloudBrainUrl(`https://ok.example.com/projects/${UUID}/docs/intro?x=1#frag`),
    ).toEqual({
      origin: 'https://ok.example.com',
      projectId: UUID,
      projectUrl: `https://ok.example.com/brains/${UUID}`,
    });
  });

  test('accepts a trailing slash and surrounding whitespace', () => {
    expect(parseCloudBrainUrl(`  https://ok.example.com/projects/${UUID}/  `)).toEqual({
      origin: 'https://ok.example.com',
      projectId: UUID,
      projectUrl: `https://ok.example.com/brains/${UUID}`,
    });
  });

  test('allows http on loopback hosts for local Cloud servers', () => {
    expect(parseCloudBrainUrl(`http://127.0.0.1:8787/projects/${UUID}`)?.origin).toBe(
      'http://127.0.0.1:8787',
    );
    expect(parseCloudBrainUrl(`http://localhost/projects/${UUID}`)?.origin).toBe(
      'http://localhost',
    );
  });

  test('rejects http on a non-loopback host', () => {
    expect(parseCloudBrainUrl(`http://ok.example.com/projects/${UUID}`)).toBeNull();
  });

  test('rejects a non-http(s) scheme', () => {
    expect(parseCloudBrainUrl(`ftp://ok.example.com/projects/${UUID}`)).toBeNull();
    expect(parseCloudBrainUrl(`file:///projects/${UUID}`)).toBeNull();
  });

  test('rejects embedded credentials', () => {
    expect(parseCloudBrainUrl(`https://user:pass@ok.example.com/projects/${UUID}`)).toBeNull();
  });

  test('rejects a path that is not /brains/<id> or /projects/<id>', () => {
    expect(parseCloudBrainUrl(`https://ok.example.com/brain/${UUID}`)).toBeNull();
    expect(parseCloudBrainUrl(`https://ok.example.com/workspace/${UUID}`)).toBeNull();
    expect(parseCloudBrainUrl(`https://ok.example.com/w/${UUID}`)).toBeNull();
    expect(parseCloudBrainUrl('https://ok.example.com/workspaces')).toBeNull();
    expect(parseCloudBrainUrl('https://ok.example.com/')).toBeNull();
  });

  test('rejects empty and non-URL input', () => {
    expect(parseCloudBrainUrl('')).toBeNull();
    expect(parseCloudBrainUrl('   ')).toBeNull();
    expect(parseCloudBrainUrl('not a url at all')).toBeNull();
    expect(parseCloudBrainUrl(`ok.example.com/projects/${UUID}`)).toBeNull();
  });
});

describe('cloudPageAddress', () => {
  test.each([
    ['#/notes/plan.md', '/acme/docs/~/notes/plan.md'],
    ['#/guide.mdx#install', '/acme/docs/~/guide.mdx#install'],
    ['#/plans/Q4%20roadmap%3F%23.md', '/acme/docs/~/plans/Q4%20roadmap%3F%23.md'],
    ['#/settings.md', '/acme/docs/~/settings.md'],
    ['#/Skills.mdx', '/acme/docs/~/Skills.mdx'],
    ['#/tool.py', '/acme/docs/~/tool.py'],
    ['#/README', '/acme/docs/~/README'],
    ['#/specs/', '/acme/docs/~/specs/'],
    ['#/', '/acme/docs/~/'],
    ['#/?thread=t%201', '/acme/docs/?thread=t%201'],
  ] as const)('puts the page route %s in the path as %s', (route, address) => {
    expect(cloudPageAddress('/acme/docs', route)).toBe(address);
  });

  test.each([
    ['#/settings', '/acme/docs/~/-/settings'],
    ['#/settings/', '/acme/docs/~/-/settings/'],
    ['#/Skills/intro.md', '/acme/docs/~/-/Skills/intro.md'],
    ['#/-/draft.md', '/acme/docs/~/-/-/draft.md'],
    ['#/notes/settings.md', '/acme/docs/~/notes/settings.md'],
  ] as const)(
    'gives a root name the app uses for its own views the ~/-/ form: %s',
    (route, address) => {
      expect(cloudPageAddress('/acme/docs', route)).toBe(address);
    },
  );
});

describe('stored brain addresses', () => {
  const origin = 'https://ok.example.com';

  test('a stored /projects/ address reads as its /brains/ address, and a /brains/ one is unchanged', () => {
    expect(currentCloudBrainUrl(`${origin}/projects/${UUID}`)).toBe(`${origin}/brains/${UUID}`);
    expect(currentCloudBrainUrl(`${origin}/brains/${UUID}`)).toBe(`${origin}/brains/${UUID}`);
    expect(currentCloudBrainUrl(`${origin}/projects/${BRAIN_ID}`)).toBe(
      `${origin}/brains/${BRAIN_ID}`,
    );
  });

  test('a stored key that is not exactly a brain address is kept as written', () => {
    for (const key of [
      '/Users/me/notes',
      `${origin}/projects/${UUID}/docs/intro`,
      `${origin}/projects/${UUID}/`,
      `http://ok.example.com/projects/${UUID}`,
    ])
      expect(currentCloudBrainUrl(key)).toBe(key);
  });

  test('storage names stay derived from the /projects/ form whichever form the address is in', () => {
    expect(cloudBrainStorageKey(`${origin}/brains/${UUID}`)).toBe(`${origin}/projects/${UUID}`);
    expect(cloudBrainStorageKey(`${origin}/projects/${UUID}`)).toBe(`${origin}/projects/${UUID}`);
    expect(cloudBrainStorageKey('/Users/me/notes')).toBe('/Users/me/notes');
  });
});

describe('cloudBrainBaseUrl', () => {
  const origin = 'https://ok.example.com';

  test('issues the /brains/ address, and the earlier /projects/ address only when asked', () => {
    expect(cloudBrainBaseUrl(origin, UUID)).toBe(`${origin}/brains/${UUID}`);
    expect(cloudBrainBaseUrl(origin, UUID, 'projects')).toBe(`${origin}/projects/${UUID}`);
  });

  test('accepts exactly the /brains/ and /projects/ addresses of the brain', () => {
    expect(acceptedCloudBrainBaseUrls(origin, UUID)).toEqual([
      `${origin}/brains/${UUID}`,
      `${origin}/projects/${UUID}`,
    ]);
  });
});
