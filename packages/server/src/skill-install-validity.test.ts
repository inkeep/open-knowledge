import { describe, expect, test } from 'vitest';
import { reservedSkillNameError, validateSkillMdForInstall } from './skill-install-validity.ts';

describe('validateSkillMdForInstall', () => {
  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('reads frontmatter that follows a byte-order mark (%s)', (_name, eol) => {
    const raw = `\uFEFF---${eol}name: trip-log${eol}description: Use when logging.${eol}---${eol}${eol}# Steps${eol}`;

    expect(validateSkillMdForInstall(raw, 'trip-log')).toEqual({ errors: [], warnings: [] });
  });

  test('a SKILL.md without frontmatter is refused', () => {
    expect(validateSkillMdForInstall('\uFEFF# Steps\n', 'trip-log').errors).toEqual([
      'SKILL.md has no valid `---` frontmatter block (name + description required).',
    ]);
  });
});

describe('reservedSkillNameError', () => {
  test.each(['openknowledge', 'openknowledge-notes', 'open-knowledge', 'open-knowledge-notes'])(
    'refuses a user skill named %s',
    (name) => {
      expect(reservedSkillNameError(name)).toBe(
        `"${name}" uses a reserved prefix (\`openknowledge*\` and \`open-knowledge*\` are reserved for OpenKnowledge's shipped skills) — choose another name.`,
      );
    },
  );

  test('accepts an ordinary name, a renamed pack name and an explicitly allowed reserved name', () => {
    expect(reservedSkillNameError('notes')).toBeUndefined();
    expect(reservedSkillNameError('open-knowledge-pack-plain-notes')).toBeUndefined();
    expect(reservedSkillNameError('openknowledge', { allowReservedName: true })).toBeUndefined();
  });
});
