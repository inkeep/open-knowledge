import { expect, test } from 'vitest';
import { canonicalJson, folderSyncDigest } from './digest.ts';

test.each([
  {
    name: 'nested key ordering and omitted properties',
    value: { b: [2, 1], omitted: undefined, a: { y: 2, x: 1 } },
    canonical: '{"a":{"x":1,"y":2},"b":[2,1]}',
    digest: 'sha256:0179d4d546e9a05e1bd9ae05f07d669d29de9b281e01af9fd66d12bd722910f2',
  },
  {
    name: 'Unicode and escaping',
    value: { path: 'media/ünïcode "photo".png', line: 'a\nb\\c' },
    canonical: '{"line":"a\\nb\\\\c","path":"media/ünïcode \\"photo\\".png"}',
    digest: 'sha256:6ad2cd107c341b7cac67ed0389bf1c9750880c5a899ed9d665f1292b74482008',
  },
  {
    name: 'array order',
    value: [1, 2],
    canonical: '[1,2]',
    digest: 'sha256:49a64717d5d4cb19952e6eac2946415cf6879adacf9908e7d872332d32c6e684',
  },
  {
    name: 'array order reversed',
    value: [2, 1],
    canonical: '[2,1]',
    digest: 'sha256:af1a1fc110b6094c48582b0ef83553cb7908d7a4365424eef28e76ef6c88d630',
  },
  {
    name: 'empty containers and null',
    value: { object: {}, array: [], value: null },
    canonical: '{"array":[],"object":{},"value":null}',
    digest: 'sha256:1fcbf9b10b9447ab3921ef13ca13c6a8f4df9be5c737ee25b1292eaec4c19904',
  },
  {
    name: 'primitives',
    value: [true, false, 0, -1.5, ''],
    canonical: '[true,false,0,-1.5,""]',
    digest: 'sha256:8ae0559860b99146d83c41945d82d859be487a1aef2fa41f1897160bf9f2dc80',
  },
  {
    name: 'null',
    value: null,
    canonical: 'null',
    digest: 'sha256:74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  },
  {
    name: 'undefined fallback',
    value: undefined,
    canonical: 'null',
    digest: 'sha256:74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  },
])('preserves canonical bytes and digest for $name', ({ value, canonical, digest }) => {
  expect(canonicalJson(value)).toBe(canonical);
  expect(folderSyncDigest(value)).toBe(digest);
});
