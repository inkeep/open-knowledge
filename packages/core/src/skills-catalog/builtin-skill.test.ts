import { describe, expect, test } from 'vitest';
import { applyPathSetToFm, detectFmRegion } from '../bridge/frontmatter-region.ts';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';
import {
  BUILTIN_SKILL_HASH_KEY,
  BUILTIN_SKILL_VERSION_KEY,
  builtinSkillContentHash,
  isCloudWrittenSkillMd,
  openKnowledgeSkillTextFor,
} from './builtin-skill.ts';

const SKILL_MD =
  '---\nname: open-knowledge\ndescription: "How to use OpenKnowledge."\nmetadata:\n  author: "Inkeep"\n---\n# Rules\n\nRead first.\n';

function stamped(text: string, version: string, hash: string): string {
  const { fenced, body } = detectFmRegion(text);
  const versioned = applyPathSetToFm(fenced, ['metadata', BUILTIN_SKILL_VERSION_KEY], version);
  if (!versioned.ok) throw new Error('version stamp failed');
  const hashed = applyPathSetToFm(versioned.nextFenced, ['metadata', BUILTIN_SKILL_HASH_KEY], hash);
  if (!hashed.ok) throw new Error('hash stamp failed');
  return `${hashed.nextFenced}${body}`;
}

describe('builtinSkillContentHash', () => {
  const bundle = [
    { path: 'SKILL.md', text: SKILL_MD },
    { path: 'references/tools.md', text: '# Tools\n' },
  ];

  test.each([
    ['with other metadata', SKILL_MD],
    ['without metadata', '---\nname: open-knowledge\ndescription: Use it.\n---\n# Rules\n'],
  ])('a SKILL.md %s hashes the same before and after both stamps are written', async (_, text) => {
    const shipped = [{ path: 'SKILL.md', text }];
    const copy = [{ path: 'SKILL.md', text: stamped(text, '0.9.0', 'sha256:recorded') }];
    expect(copy[0]?.text).not.toBe(text);
    expect(await builtinSkillContentHash(copy)).toBe(await builtinSkillContentHash(shipped));
  });

  test('file order does not change the hash', async () => {
    expect(await builtinSkillContentHash([...bundle].reverse())).toBe(
      await builtinSkillContentHash(bundle),
    );
  });

  test.each([
    ['a one-character body edit', [{ path: 'SKILL.md', text: SKILL_MD.replace('first', 'First') }]],
    [
      'a changed description',
      [{ path: 'SKILL.md', text: SKILL_MD.replace('How to use', 'How to run') }],
    ],
    ['a changed reference', [bundle[0], { path: 'references/tools.md', text: '# Tools!\n' }]],
    ['a renamed reference', [bundle[0], { path: 'references/tool.md', text: '# Tools\n' }]],
    ['an added file', [...bundle, { path: 'notes.md', text: 'note\n' }]],
  ])('%s changes the hash', async (_, files) => {
    expect(await builtinSkillContentHash(files)).not.toBe(await builtinSkillContentHash(bundle));
  });
});

describe('isCloudWrittenSkillMd', () => {
  const skillMd = (metadata: string) =>
    `---\nname: open-knowledge\ndescription: x\nmetadata:\n${metadata}\n---\n# Body\n`;

  test.each([
    ['the Cloud channel stamp', skillMd('  author: Inkeep\n  openknowledge-channel: cloud'), true],
    [
      'a Cloud store install, which keeps the channel stamp beside its version stamp',
      skillMd('  openknowledge-channel: cloud\n  openknowledge-version: 0.9.0'),
      true,
    ],
    [
      'a version stamp alone, as a Stable store install writes it',
      skillMd('  author: Inkeep\n  openknowledge-version: 0.9.0'),
      false,
    ],
    [
      'Stable bundle metadata',
      skillMd('  author: Inkeep\n  repository: https://github.com/inkeep/open-knowledge-skills'),
      false,
    ],
    ['another channel', skillMd('  openknowledge-channel: stable'), false],
    ['no frontmatter', '# Just a body\n', false],
    ['unparseable frontmatter', '---\nname: [unclosed\n---\n', false],
  ])('%s', async (_, text, expected) => {
    expect(await isCloudWrittenSkillMd(text)).toBe(expected);
  });
});

describe('openKnowledgeSkillTextFor', () => {
  const shipped = [
    '---',
    'name: openknowledge',
    'compatibility: Any agent host with the openknowledge-cloud command.',
    '---',
    'Brains live on this computer or in OpenKnowledge Cloud.',
    '- Use the `openknowledge-cloud` command.',
    'openknowledge-cloud --brain <scope/name> skills list',
    'Add it in the OpenKnowledge Cloud app under Settings > Agent connections.',
    '',
  ].join('\n');

  test.each([
    ['stable', 'openknowledge', 'OpenKnowledge app'],
    ['beta', 'openknowledge-beta', 'OpenKnowledge Beta app'],
  ] as const)('names the %s app and its command', (name, command, app) => {
    const text = openKnowledgeSkillTextFor(shipped, DESKTOP_PRODUCTS[name]);
    expect(text).not.toContain('openknowledge-cloud');
    expect(text).toContain(`compatibility: Any agent host with the ${command} command.`);
    expect(text).toContain(`- Use the \`${command}\` command.`);
    expect(text).toContain(`${command} --brain <scope/name> skills list`);
    expect(text).toContain(`Add it in the ${app} under Settings`);
    expect(text).toContain('name: openknowledge\n');
    expect(text).toContain('on this computer or in OpenKnowledge Cloud.');
  });

  test('leaves the Cloud app its own names', () => {
    expect(openKnowledgeSkillTextFor(shipped, DESKTOP_PRODUCTS.cloud)).toBe(shipped);
  });
});
