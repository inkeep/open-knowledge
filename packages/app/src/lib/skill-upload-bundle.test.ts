import { deflateRawSync } from 'node:zlib';
import {
  SKILL_SERVE_MAX_BYTES,
  SKILL_SERVE_MAX_FILES,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { expect, test } from 'vitest';
import { readSkillUpload } from './skill-upload-bundle';

const SKILL = '---\nname: notes-skill\ndescription: Notes.\n---\n\n# Notes\n';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);

function zip(entries: readonly (readonly [string, Uint8Array, 0 | 8, number?])[]): File {
  const encoder = new TextEncoder();
  const u16 = (value: number) => [value & 0xff, value >> 8];
  const u32 = (value: number) => [...u16(value & 0xffff), ...u16(value >>> 16)];
  const localExtra = [...u16(0xcafe), ...u16(2), 1, 2];
  const centralExtra = [...u16(0xcafe), ...u16(0)];
  const comment = [...encoder.encode('note')];
  const local: number[] = [];
  const central: number[] = [];
  for (const [path, bytes, method, declared = bytes.length] of entries) {
    const name = [...encoder.encode(path)];
    const data = [...(method === 8 ? deflateRawSync(bytes) : bytes)];
    const sizes = [...u32(0), ...u32(data.length), ...u32(declared), ...u16(name.length)];
    const offset = local.length;
    local.push(...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(method), ...u32(0));
    local.push(...sizes, ...u16(localExtra.length), ...name, ...localExtra, ...data);
    central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(method), ...u32(0));
    central.push(...sizes, ...u16(centralExtra.length), ...u16(comment.length), ...u16(0));
    central.push(...u16(0), ...u32(0), ...u32(offset), ...name, ...centralExtra, ...comment);
  }
  const end = [
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(entries.length),
    ...u16(entries.length),
    ...u32(central.length),
    ...u32(local.length),
    ...u16(0),
  ];
  return new File([new Uint8Array([...local, ...central, ...end])], 'notes-skill.zip');
}

const text = (value: string) => new TextEncoder().encode(value);
const UTF16_SKILL = new Uint8Array([
  0xff,
  0xfe,
  ...new Uint8Array(Uint16Array.from(SKILL, (character) => character.charCodeAt(0)).buffer),
]);

function picked(path: string, body: string): File {
  const file = new File([body], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

test('a zip holding one skill folder becomes text files and binary companions under its name', async () => {
  const bundle = await readSkillUpload([
    zip([
      ['notes-skill/', new Uint8Array(), 0],
      ['notes-skill/SKILL.md', text(SKILL), 8],
      ['notes-skill/references/guide.md', text('Guide\n'), 0],
      ['notes-skill/assets/logo.png', PNG, 8],
      ['__MACOSX/notes-skill/._SKILL.md', PNG, 0],
    ]),
  ]);
  expect(bundle).toMatchObject({
    ok: true,
    name: 'notes-skill',
    label: 'notes-skill.zip',
    files: [
      { path: 'SKILL.md', text: SKILL },
      { path: 'references/guide.md', text: 'Guide\n' },
    ],
    companions: [{ path: 'assets/logo.png', base64: btoa(String.fromCharCode(...PNG)) }],
  });
});

test('a zip with SKILL.md at its top takes the archive name', async () => {
  expect(await readSkillUpload([zip([['SKILL.md', text(SKILL), 0]])])).toMatchObject({
    ok: true,
    name: 'notes-skill',
    files: [{ path: 'SKILL.md' }],
  });
});

test('picked folder files keep their paths below the skill folder', async () => {
  expect(
    await readSkillUpload([
      picked('notes-skill/SKILL.md', SKILL),
      picked('notes-skill/scripts/run.sh', 'echo hi\n'),
    ]),
  ).toMatchObject({
    ok: true,
    name: 'notes-skill',
    label: 'notes-skill',
    files: [{ path: 'SKILL.md' }, { path: 'scripts/run.sh', text: 'echo hi\n' }],
    companions: [],
  });
});

test('version control and dependency folders inside the skill are left out', async () => {
  expect(
    await readSkillUpload([
      zip([
        ['notes-skill/SKILL.md', text(SKILL), 0],
        ['notes-skill/.git/HEAD', text('ref: refs/heads/main\n'), 0],
        ['notes-skill/node_modules/dep/index.js', text('x'), 0],
        ['notes-skill/scripts/run.sh', text('echo hi\n'), 0],
      ]),
    ]),
  ).toMatchObject({
    ok: true,
    files: [
      { path: 'SKILL.md', text: SKILL },
      { path: 'scripts/run.sh', text: 'echo hi\n' },
    ],
    companions: [],
  });
});

test.each([
  ['start with ./', ['./', './references/', './SKILL.md', './references/guide.md']],
  [
    'use backslashes',
    [
      'notes-skill\\',
      'notes-skill\\references\\',
      'notes-skill\\SKILL.md',
      'notes-skill\\references\\guide.md',
    ],
  ],
] as const)('entry names that %s are read as the same paths', async (_label, names) => {
  const body = (name: string) =>
    name.endsWith('SKILL.md') ? SKILL : name.endsWith('.md') ? 'Guide\n' : '';
  expect(
    await readSkillUpload([zip(names.map((name) => [name, text(body(name)), 0] as const))]),
  ).toMatchObject({
    ok: true,
    name: 'notes-skill',
    files: [
      { path: 'SKILL.md', text: SKILL },
      { path: 'references/guide.md', text: 'Guide\n' },
    ],
  });
});

test('an archive with as many files as a bundle may hold is read', async () => {
  const bundle = await readSkillUpload([
    zip([
      ['notes-skill/SKILL.md', text(SKILL), 0],
      ...Array.from(
        { length: SKILL_SERVE_MAX_FILES - 1 },
        (_, index) => [`notes-skill/references/${index}.md`, text('x'), 0] as const,
      ),
    ]),
  ]);
  expect(bundle).toMatchObject({ ok: true });
  expect(bundle.ok ? bundle.files : []).toHaveLength(SKILL_SERVE_MAX_FILES);
});

test.each([
  ['no files', [], 'empty'],
  ['bytes that are not a zip', [new File(['nope'], 'x.zip')], 'invalid_archive'],
  ['a path that climbs out', [zip([['../SKILL.md', text(SKILL), 0]])], 'unsafe_path'],
  ['no SKILL.md', [zip([['notes/readme.md', text('x'), 0]])], 'no_skill'],
  [
    'two skills',
    [
      zip([
        ['a/SKILL.md', text(SKILL), 0],
        ['b/SKILL.md', text(SKILL), 0],
      ]),
    ],
    'multiple_skills',
  ],
  [
    'a name that is not a skill name',
    [zip([['Bad Name/SKILL.md', text(SKILL), 0]])],
    'invalid_name',
  ],
  ['a SKILL.md that is not text', [zip([['notes-skill/SKILL.md', UTF16_SKILL, 0]])], 'no_skill'],
  [
    'more files than a bundle may hold',
    [
      picked('notes-skill/SKILL.md', SKILL),
      ...Array.from({ length: SKILL_SERVE_MAX_FILES }, (_, index) =>
        picked(`notes-skill/references/${index}.md`, 'x'),
      ),
    ],
    'too_large',
  ],
  [
    'a skill that declares more bytes than a bundle may hold',
    [
      zip([
        ['notes-skill/SKILL.md', text(SKILL), 0],
        ['notes-skill/assets/logo.png', PNG, 8, SKILL_SERVE_MAX_BYTES + 1],
      ]),
    ],
    'too_large',
  ],
  [
    'an entry that inflates past its declared size',
    [
      zip([
        ['notes-skill/SKILL.md', text(SKILL), 0],
        ['notes-skill/references/guide.md', new Uint8Array(4096), 8, 16],
      ]),
    ],
    'invalid_archive',
  ],
] as const)('refuses %s', async (_label, files, reason) => {
  expect(await readSkillUpload(files)).toEqual({ ok: false, reason });
});
