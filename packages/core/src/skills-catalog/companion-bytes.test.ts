import { expect, test } from 'vitest';
import { sha256Hex } from '../uploads/digest.ts';
import {
  decodeSkillCompanions,
  encodeSkillCompanion,
  skillBundleFingerprint,
} from './companion-bytes.ts';

const manifest = [{ path: 'SKILL.md', text: '---\nname: pdf\ndescription: PDF.\n---\n' }];

test('companion transfer round trips arbitrary bytes and verifies their digest', async () => {
  const bytes = new Uint8Array([0, 255, 128, 10, 13, 27]);
  const encoded = await encodeSkillCompanion('scripts/run.bin', bytes);
  expect(encoded.base64).toBe('AP+ACg0b');
  expect(await decodeSkillCompanions(manifest, [encoded])).toEqual([
    { path: 'scripts/run.bin', bytes },
  ]);
  await expect(
    decodeSkillCompanions(manifest, [{ ...encoded, sha256: '0'.repeat(64) }]),
  ).rejects.toThrow('digest mismatch');
});

test('companion transfer enforces combined limits and paths before import', async () => {
  const encoded = await encodeSkillCompanion('scripts/run', new Uint8Array([1]));
  for (const path of ['../outside', '/absolute', 'scripts\\outside', 'SKILL.md'])
    await expect(decodeSkillCompanions(manifest, [{ ...encoded, path }])).rejects.toThrow();
  await expect(decodeSkillCompanions(manifest, [encoded, encoded])).rejects.toThrow('duplicate');
  await expect(
    decodeSkillCompanions(
      Array.from({ length: 512 }, (_, i) => ({ path: `${i}.md`, text: '' })),
      [encoded],
    ),
  ).rejects.toThrow('file limit');
  await expect(
    decodeSkillCompanions([{ path: 'SKILL.md', text: 'a'.repeat(16 * 1024 * 1024) }], [encoded]),
  ).rejects.toThrow('byte limit');
  await expect(decodeSkillCompanions(manifest, [{ ...encoded, base64: 'AQ' }])).rejects.toThrow(
    'encoding',
  );
});

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function platformCanonicalBytes(base64: string): Uint8Array<ArrayBuffer> | undefined {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return undefined;
  }
  return btoa(binary) === base64
    ? Uint8Array.from(binary, (character) => character.charCodeAt(0))
    : undefined;
}

test('companion bytes accept exactly the canonical padded base64 the platform encoder produces', async () => {
  const lastQuantums = [...ALPHABET].flatMap((first) =>
    [...ALPHABET].map((second) => `${first}${second}==`),
  );
  const threeCharQuantums = [...ALPHABET].map((third) => `AP${third}=`);
  const edges = [
    '',
    'AQ',
    'AQ=',
    'AQ===',
    'A===',
    '====',
    'AQ==AQ==',
    'A=Q=',
    ' AQ==',
    'AQ==\n',
    'A Q==',
    'AQ\t==',
    'AP-ACg0b',
    'AP_ACg0b',
    'AP+ACg0',
    'AP+ACg0b=',
    'AQé=',
    'AQ\u0000=',
    'AP+ACg0b'.replace('A', 'Ａ'),
  ];
  for (const base64 of [...lastQuantums, ...threeCharQuantums, ...edges]) {
    const expected = platformCanonicalBytes(base64);
    const sha256 = await sha256Hex(expected ?? new Uint8Array());
    const decoding = decodeSkillCompanions(manifest, [{ path: 'raw.bin', base64, sha256 }]);
    if (expected === undefined)
      await expect(decoding, base64).rejects.toThrow('Invalid companion encoding.');
    else expect(await decoding, base64).toEqual([{ path: 'raw.bin', bytes: expected }]);
  }
});

test('companion bytes round trip a large payload unchanged', async () => {
  const bytes = Uint8Array.from({ length: 3 * 1024 * 1024 + 2 }, (_, index) => (index * 151) % 256);
  const encoded = await encodeSkillCompanion('assets/large.bin', bytes);
  expect(await decodeSkillCompanions(manifest, [encoded])).toEqual([
    { path: 'assets/large.bin', bytes },
  ]);
});

test('case-folded paths cannot replace the manifest or another file', async () => {
  const encoded = await encodeSkillCompanion('skill.md', new Uint8Array([0, 255]));
  for (const path of ['skill.md', 'Skill.MD', 'SKILL.MD', 'ſkill.md']) {
    await expect(decodeSkillCompanions(manifest, [{ ...encoded, path }])).rejects.toThrow();
    await expect(decodeSkillCompanions([], [{ ...encoded, path }])).rejects.toThrow();
  }
  await expect(
    decodeSkillCompanions(
      [...manifest, { path: 'references/Note.md', text: 'original' }],
      [{ ...encoded, path: 'References/note.MD' }],
    ),
  ).rejects.toThrow('duplicate');
  await expect(
    decodeSkillCompanions(manifest, [
      { ...encoded, path: 'run.bin' },
      { ...encoded, path: 'RUN.BIN' },
    ]),
  ).rejects.toThrow('duplicate');
  await expect(
    decodeSkillCompanions([...manifest, { path: 'skill.md', text: 'replacement' }], []),
  ).rejects.toThrow('duplicate');
});

test('Unicode case-folded companion paths cannot collide with text files', async () => {
  const encoded = await encodeSkillCompanion('references/ſource.md', new Uint8Array([0]));
  await expect(
    decodeSkillCompanions(
      [...manifest, { path: 'references/source.md', text: 'original' }],
      [encoded],
    ),
  ).rejects.toThrow('duplicate');
});

test('a bundle fingerprint follows text and companion bytes, not companion order', async () => {
  const logo = await encodeSkillCompanion('logo.png', new Uint8Array([1, 2, 3]));
  const run = await encodeSkillCompanion('scripts/run', new Uint8Array([4]));
  const bundle = { files: manifest, companions: [logo, run] };
  expect(skillBundleFingerprint({ files: manifest, companions: [run, logo] })).toBe(
    skillBundleFingerprint(bundle),
  );
  expect(
    skillBundleFingerprint({
      files: [{ path: 'SKILL.md', text: 'changed' }],
      companions: [logo, run],
    }),
  ).not.toBe(skillBundleFingerprint(bundle));
  const edited = await encodeSkillCompanion('logo.png', new Uint8Array([1, 2, 4]));
  expect(skillBundleFingerprint({ files: manifest, companions: [edited, run] })).not.toBe(
    skillBundleFingerprint(bundle),
  );
  expect(skillBundleFingerprint({ files: manifest, companions: [logo] })).not.toBe(
    skillBundleFingerprint(bundle),
  );
});
