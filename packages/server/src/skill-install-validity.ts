import {
  containsXmlTag,
  hasReservedSkillNamePrefix,
  parseFrontmatterRecord,
  RENAMED_PACK_SKILLS,
  RESERVED_SKILL_NAME_PREFIXES,
} from '@inkeep/openknowledge-core';

const CONFLICT_MARKER_RES = [/^<{7} /m, /^={7}$/m, /^>{7} /m];

export const SCRIPTS_PRESENT_INSTALL_WARNING =
  'This skill includes executable `scripts/`. After you install it, the AI agent in your editor (Claude, Cursor, Codex) can run them — OpenKnowledge itself never runs anything. Review the scripts before sharing.';

export const NO_BRAIN_TARGETS_INSTALL_WARNING =
  'No editor is configured for this brain, so nothing was projected. Set one up (add .mcp.json / .cursor/mcp.json / .codex/config.toml) or pass explicit `targets`.';

export interface SkillContentValidity {
  readonly errors: string[];
  readonly warnings: string[];
}

export function reservedSkillNameError(
  name: string,
  opts?: { allowReservedName?: boolean },
): string | undefined {
  const usesReservedName =
    hasReservedSkillNamePrefix(name) && RENAMED_PACK_SKILLS[name] === undefined;
  return !opts?.allowReservedName && usesReservedName
    ? `"${name}" uses a reserved prefix (${RESERVED_SKILL_NAME_PREFIXES.map((prefix) => `\`${prefix}*\``).join(' and ')} are reserved for OpenKnowledge's shipped skills) — choose another name.`
    : undefined;
}

export function validateSkillMdForInstall(raw: string, name: string): SkillContentValidity {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (CONFLICT_MARKER_RES.some((re) => re.test(raw))) {
    errors.push(
      'SKILL.md contains git conflict markers (`<<<<<<<` / `=======` / `>>>>>>>`). Resolve the conflict before installing.',
    );
  }
  const fm = parseFrontmatterRecord(raw);
  if (fm === null) {
    errors.push('SKILL.md has no valid `---` frontmatter block (name + description required).');
  } else {
    const fmName = fm.name;
    const fmDesc = fm.description;
    if (typeof fmName !== 'string' || fmName.length === 0) {
      errors.push('SKILL.md frontmatter.name is missing or empty.');
    } else if (fmName !== name) {
      errors.push(
        `SKILL.md frontmatter.name ("${fmName}") must equal the skill directory ("${name}").`,
      );
    }
    if (typeof fmDesc !== 'string' || fmDesc.length === 0) {
      warnings.push('This skill has no `description`. Add one so agents know when to use it.');
    }
    if (
      (typeof fmName === 'string' && containsXmlTag(fmName)) ||
      (typeof fmDesc === 'string' && containsXmlTag(fmDesc))
    ) {
      errors.push(
        'SKILL.md name/description contains XML tags (`<...>`), which break the skill loader.',
      );
    }
  }
  return { errors, warnings };
}
