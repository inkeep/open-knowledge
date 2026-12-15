import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  buildSkillRegistry,
  buildSkillUri,
  classifySkillServability,
  groupSkillsByIdentity,
  parseSkillUri,
  SKILL_CANONICAL_PRECEDENCE,
  type SkillServabilityInput,
  skillFileDigest,
} from '../index.ts';

import {
  isProtectedSkillName,
  isReservedForSource,
  isReservedSkillName,
  skillCompanionDocumentPaths,
} from './served-skill.ts';

const BRAIN = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';
const MIB = 1024 * 1024;

function skillMd(frontmatter: string, body = 'Use this skill.\n'): string {
  return `---\n${frontmatter}\n---\n${body}`;
}

function input(overrides: Partial<SkillServabilityInput> = {}): SkillServabilityInput {
  return {
    dirName: 'pdf',
    skillMd: skillMd('name: pdf\ndescription: Work with PDF files.'),
    fileCount: 3,
    totalBytes: 2048,
    hasBinaryAsset: false,
    ...overrides,
  };
}

describe('classifySkillServability', () => {
  test('a well-formed skill is servable with its verbatim frontmatter', () => {
    const result = classifySkillServability(
      input({ skillMd: skillMd('name: pdf\ndescription: Work with PDF files.\nlicense: MIT') }),
    );
    expect(result).toEqual({
      servable: true,
      name: 'pdf',
      description: 'Work with PDF files.',
      frontmatter: { name: 'pdf', description: 'Work with PDF files.', license: 'MIT' },
    });
  });

  test('folder name differing from frontmatter name is unservable', () => {
    expect(classifySkillServability(input({ dirName: 'pdf-tools' }))).toEqual({
      servable: false,
      reason: 'name_mismatch',
    });
  });

  test('a SKILL.md whose frontmatter has no name is unservable even though the folder is named', () => {
    expect(
      classifySkillServability(input({ skillMd: skillMd('description: Work with PDF files.') })),
    ).toEqual({ servable: false, reason: 'name_missing' });
  });

  test('a SKILL.md without frontmatter is unservable for a missing name', () => {
    expect(classifySkillServability(input({ skillMd: '# PDF\n' }))).toEqual({
      servable: false,
      reason: 'name_missing',
    });
  });

  test('a blank description is unservable', () => {
    expect(
      classifySkillServability(input({ skillMd: skillMd('name: pdf\ndescription: "  "') })),
    ).toEqual({ servable: false, reason: 'description_missing' });
  });

  test('an absent description is unservable', () => {
    expect(classifySkillServability(input({ skillMd: skillMd('name: pdf') }))).toEqual({
      servable: false,
      reason: 'description_missing',
    });
  });

  test.each([
    ['uppercase letters', 'Pdf'],
    ['an underscore', 'bad_name'],
    ['a leading hyphen', '-pdf'],
    ['a trailing hyphen', 'pdf-'],
    ['a doubled hyphen', 'pdf--tools'],
    ['65 characters', 'a'.repeat(65)],
  ])('a name with %s breaks the naming rules', (_label, name) => {
    expect(
      classifySkillServability(
        input({ dirName: name, skillMd: skillMd(`name: "${name}"\ndescription: d`) }),
      ),
    ).toEqual({ servable: false, reason: 'name_invalid' });
  });

  test('a 64-character name is servable', () => {
    const name = 'a'.repeat(64);
    expect(
      classifySkillServability(
        input({ dirName: name, skillMd: skillMd(`name: ${name}\ndescription: d`) }),
      ).servable,
    ).toBe(true);
  });

  test('a description longer than 1024 characters is unservable', () => {
    expect(
      classifySkillServability(
        input({ skillMd: skillMd(`name: pdf\ndescription: ${'x'.repeat(1025)}`) }),
      ),
    ).toEqual({ servable: false, reason: 'description_too_long' });
  });

  test('description length counts characters, not UTF-16 units', () => {
    expect(
      classifySkillServability(
        input({ skillMd: skillMd(`name: pdf\ndescription: ${'😀'.repeat(1024)}`) }),
      ).servable,
    ).toBe(true);
  });

  test.each([
    [
      'an oversized compatibility value',
      `compatibility: ${'x'.repeat(501)}`,
      'compatibility_invalid',
    ],
    ['a blank compatibility value', 'compatibility: ""', 'compatibility_invalid'],
    ['non-string metadata', 'metadata: [one, two]', 'metadata_invalid'],
    ['a non-string metadata value', 'metadata:\n  version: 1', 'metadata_invalid'],
    ['a timestamp metadata value', 'metadata: !!timestamp 2020-01-01', 'metadata_invalid'],
    ['an ordered-map metadata value', 'metadata: !!omap [{a: b}]', 'metadata_invalid'],
    ['a non-string license', 'license: 7', 'license_invalid'],
    ['non-string allowed tools', 'allowed-tools: [Read, Bash]', 'allowed_tools_invalid'],
  ])('%s is not served', (_label, field, reason) => {
    expect(
      classifySkillServability(
        input({ skillMd: skillMd(`name: pdf\ndescription: Work with PDF files.\n${field}`) }),
      ),
    ).toEqual({ servable: false, reason });
  });

  test('valid optional fields remain in the served frontmatter', () => {
    const frontmatter =
      'name: pdf\ndescription: Work with PDF files.\nlicense: MIT\ncompatibility: Requires Python\nmetadata:\n  version: "1"\nallowed-tools: Read Bash';
    expect(classifySkillServability(input({ skillMd: skillMd(frontmatter) }))).toEqual({
      servable: true,
      name: 'pdf',
      description: 'Work with PDF files.',
      frontmatter: {
        name: 'pdf',
        description: 'Work with PDF files.',
        license: 'MIT',
        compatibility: 'Requires Python',
        metadata: { version: '1' },
        'allowed-tools': 'Read Bash',
      },
    });
  });

  test('a folder holding inert companion assets is servable within its limits', () => {
    expect(classifySkillServability(input({ hasBinaryAsset: true })).servable).toBe(true);
    expect(classifySkillServability(input({ hasBinaryAsset: true, fileCount: 513 }))).toEqual({
      servable: false,
      reason: 'too_many_files',
    });
    expect(
      classifySkillServability(input({ hasBinaryAsset: true, totalBytes: 16 * MIB + 1 })),
    ).toEqual({
      servable: false,
      reason: 'too_large',
    });
  });

  test('more than 512 files is unservable and exactly 512 is servable', () => {
    expect(classifySkillServability(input({ fileCount: 513 }))).toEqual({
      servable: false,
      reason: 'too_many_files',
    });
    expect(classifySkillServability(input({ fileCount: 512 })).servable).toBe(true);
  });

  test('more than 16 MiB is unservable and exactly 16 MiB is servable', () => {
    expect(classifySkillServability(input({ totalBytes: 16 * MIB + 1 }))).toEqual({
      servable: false,
      reason: 'too_large',
    });
    expect(classifySkillServability(input({ totalBytes: 16 * MIB })).servable).toBe(true);
  });

  test.each(['open-knowledge', 'open-knowledge-discovery'])(
    "OpenKnowledge's own skill name %s is servable like any other skill",
    (name) => {
      expect(
        classifySkillServability(
          input({ dirName: name, skillMd: skillMd(`name: ${name}\ndescription: OK behaviour.`) }),
        ),
      ).toEqual({
        servable: true,
        name,
        description: 'OK behaviour.',
        frontmatter: { name, description: 'OK behaviour.' },
      });
    },
  );

  test('a UTF-8 BOM before the frontmatter fence does not throw and still reads the frontmatter', () => {
    const result = classifySkillServability(
      input({ skillMd: `\uFEFF${skillMd('name: pdf\ndescription: Work with PDF files.')}` }),
    );
    expect(result.servable).toBe(true);
  });
});

describe('skill URIs', () => {
  test('a multi-segment store path round-trips through build then parse', () => {
    const path = '.claude/skills/pdf/references/forms/fill.md';
    const uri = buildSkillUri(BRAIN, path);
    expect(uri).toBe(`skill://${BRAIN}/.claude/skills/pdf/references/forms/fill.md`);
    expect(parseSkillUri(uri, BRAIN)).toEqual({ projectId: BRAIN, path });
  });

  test.each([
    ['a space', '.agents/skills/pdf/references/my notes.md', 'my%20notes.md'],
    ['an accented character', '.cursor/skills/pdf/references/résumé.md', 'r%C3%A9sum%C3%A9.md'],
  ])(
    'a path containing %s is percent-encoded and round-trips byte-for-byte',
    (_label, path, encoded) => {
      const uri = buildSkillUri(BRAIN, path);
      expect(uri.endsWith(`/${encoded}`)).toBe(true);
      expect(parseSkillUri(uri, BRAIN)?.path).toBe(path);
    },
  );

  test('the project id compares case-insensitively and is returned lowercase', () => {
    const upper = BRAIN.toUpperCase();
    const uri = buildSkillUri(upper, '.claude/skills/pdf/SKILL.md');
    expect(uri.startsWith(`skill://${BRAIN}/`)).toBe(true);
    expect(parseSkillUri(`skill://${upper}/.claude/skills/pdf/SKILL.md`, BRAIN)).toEqual({
      projectId: BRAIN,
      path: '.claude/skills/pdf/SKILL.md',
    });
  });

  test.each([
    [
      'a foreign project',
      'skill://00000000-0000-4000-8000-000000000000/.claude/skills/pdf/SKILL.md',
    ],
    ['a .. segment', `skill://${BRAIN}/.claude/skills/pdf/../../../secrets.md`],
    ['an encoded .. segment', `skill://${BRAIN}/.claude/skills/%2E%2E/pdf/SKILL.md`],
    ['an encoded slash', `skill://${BRAIN}/.claude/skills/pdf%2Fx/SKILL.md`],
    ['a .openknowledge/ path', `skill://${BRAIN}/.openknowledge/config.yml`],
    ['a document outside every skill root', `skill://${BRAIN}/docs/readme.md`],
    ['a skill folder with no file', `skill://${BRAIN}/.claude/skills/pdf`],
    ['an empty segment', `skill://${BRAIN}/.claude/skills//SKILL.md`],
    ['malformed percent-encoding', `skill://${BRAIN}/.claude/skills/pdf/%E0%A4%A.md`],
    ['another scheme', `file://${BRAIN}/.claude/skills/pdf/SKILL.md`],
  ])('parse refuses %s', (_label, uri) => {
    expect(parseSkillUri(uri, BRAIN)).toBeNull();
  });

  test.each([
    '.agents/skills',
    '.claude/skills',
    '.cursor/skills',
    '.codex/skills',
    '.github/skills',
    '.opencode/skills',
    '.pi/skills',
  ])('%s is a served skill root', (root) => {
    expect(parseSkillUri(buildSkillUri(BRAIN, `${root}/pdf/SKILL.md`), BRAIN)).not.toBeNull();
  });
});

describe('skillFileDigest', () => {
  test.each([
    ['a BOM', '\uFEFF---\nname: pdf\n---\n'],
    ['CRLF line endings', '---\r\nname: pdf\r\n---\r\nbody\r\n'],
    ['no trailing newline', '# PDF'],
    ['non-ASCII text', 'Résumé, naïve café, señor'],
    ['an astral-plane character', 'emoji 😀 𝄞'],
  ])('matches sha256 over the UTF-8 bytes for %s', async (_label, text) => {
    const expected = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
    expect(await skillFileDigest(text)).toBe(`sha256:${expected}`);
  });
});

describe('identical-copy grouping from the main entry', () => {
  test('the .agents/skills copy is canonical over an identical .claude/skills copy; a differing copy is its own group', () => {
    expect(SKILL_CANONICAL_PRECEDENCE[0]).toBe('agents');
    const occurrences = [
      {
        name: 'pdf',
        scope: 'project' as const,
        editor: 'claude' as const,
        contentHash: 'h1',
        dir: '.claude/skills/pdf',
      },
      {
        name: 'pdf',
        scope: 'project' as const,
        editor: 'agents' as const,
        contentHash: 'h1',
        dir: '.agents/skills/pdf',
      },
      {
        name: 'pdf',
        scope: 'project' as const,
        editor: 'codex' as const,
        contentHash: 'h2',
        dir: '.codex/skills/pdf',
      },
    ];
    const groups = groupSkillsByIdentity(occurrences);
    expect(groups).toHaveLength(2);
    const same = groups.find((g) => g.contentHash === 'h1');
    expect(same?.canonical.editor).toBe('agents');
    expect(same?.copies.map((c) => c.editor)).toEqual(['claude']);
    expect(groups.find((g) => g.contentHash === 'h2')?.canonical.editor).toBe('codex');
    expect([...buildSkillRegistry(occurrences).excludedCopyDirs]).toEqual(['.claude/skills/pdf']);
  });
});

test('Cloud companion scope derives manifest candidates for standard and custom placements', () => {
  expect(skillCompanionDocumentPaths('.agents/skills/demo/references/raw.md')).toContain(
    '.agents/skills/demo/SKILL.md',
  );
  expect(skillCompanionDocumentPaths('custom/demo/run.py')).toEqual([
    'custom/demo/SKILL.md',
    'custom/SKILL.md',
  ]);
  for (const path of [
    '.agents/skills/demo/SKILL.md',
    '.agents/skills/demo/skill.MD',
    '.agents/skills/demo/ſkill.md',
    '.agents/skills/demo/../other/run.py',
    '.agents/skills/demo//run.py',
    '.agents/skills/demo/evil\\run.py',
  ])
    expect(skillCompanionDocumentPaths(path)).toEqual([]);
});

test.each([
  ['inkeep/open-knowledge-skills', false],
  ['inkeep/open-knowledge-skills/open-knowledge-write-skill', false],
  ['https://github.com/inkeep/open-knowledge-skills', false],
  ['https://github.com/inkeep/open-knowledge-skills.git', false],
  ['inkeep/open-knowledge-plugins', false],
  ['https://github.com/inkeep/open-knowledge-plugins', false],
  ['https://github.com/inkeep/open-knowledge-plugins.git', false],
  ['inkeep/openknowledge-plugins', false],
  ['https://github.com/inkeep/openknowledge-plugins', false],
  ['https://github.com/inkeep/openknowledge-plugins.git', false],
  ['inkeep/open-knowledge-plugins-fork', true],
  ['inkeep/openknowledge-plugins-fork', true],
  ['https://skills.sh/inkeep/open-knowledge-skills/open-knowledge-write-skill', true],
  ['http://github.com/inkeep/open-knowledge-skills', true],
  ['git://github.com/inkeep/open-knowledge-skills', true],
  ['inkeep/open-knowledge-skills-fork', true],
  ['acme/open-knowledge-skills', true],
  [undefined, true],
] as const)('the write skill fetched from %s is reserved: %s', (source, reserved) => {
  expect(isReservedForSource('openknowledge-write-skill', source)).toBe(reserved);
  expect(isReservedForSource('open-knowledge-write-skill', source)).toBe(reserved);
});

test.each([
  ['openknowledge', true],
  ['openknowledge-notes', true],
  ['open-knowledge', true],
  ['open-knowledge-discovery', true],
  ['open-knowledge-pack-plain-notes', true],
  ['knowledge-base', false],
  ['my-openknowledge', false],
  ['open-notes', false],
] as const)('the skill name %s is reserved for OpenKnowledge: %s', (name, reserved) => {
  expect(isReservedSkillName(name)).toBe(reserved);
});

test('both spellings of the write skill stay editable while the rest of the reserved names are protected', () => {
  expect(isProtectedSkillName('openknowledge-write-skill')).toBe(false);
  expect(isProtectedSkillName('open-knowledge-write-skill')).toBe(false);
  expect(isProtectedSkillName('openknowledge')).toBe(true);
  expect(isProtectedSkillName('open-knowledge')).toBe(true);
});
