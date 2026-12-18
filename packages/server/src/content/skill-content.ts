import {
  applyPatchToFm,
  applyPathSetToFm,
  containsXmlTag,
  detectFmRegion,
  type FmEditError,
  type FrontmatterListChanges,
  type FrontmatterValue,
  parseFrontmatterRecord,
  prependFrontmatter,
  SKILL_NAME_REGEX,
  type SkillAuthoringWarningCode,
  type SkillFrontmatter,
} from '@inkeep/openknowledge-core';
import { stringify as stringifyYaml } from 'yaml';
import { fmEditProblemInWords } from '../fm-edit-error.ts';

const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;
const DISCOURAGED_NAME_WORDS = ['anthropic', 'claude'];
const BODY_SOFT_MAX_LINES = 500;

type SkillContentResult =
  | {
      ok: true;
      content: string;
      warnings: string[];
      warningCodes: SkillAuthoringWarningCode[];
    }
  | { ok: false; error: { code: string; message: string } };

export function composeSkillContent(input: {
  name: string;
  body: string;
  frontmatter: SkillFrontmatter;
}): SkillContentResult {
  const nameCheck = validateName(input.name);
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error };

  const fmCheck = validateFrontmatter(input.frontmatter, input.name);
  if (!fmCheck.ok) return { ok: false, error: fmCheck.error };

  const fmYaml = serializeFrontmatter(input.frontmatter);
  const content = `---\n${fmYaml}---\n${input.body}`;
  return { ok: true, content, ...skillAuthoringWarnings(input.name, input.body) };
}

export function skillAuthoringWarnings(name: string, body: string) {
  const warnings: string[] = [];
  const warningCodes: SkillAuthoringWarningCode[] = [];
  const discouraged = DISCOURAGED_NAME_WORDS.filter((w) => name.includes(w));
  if (discouraged.length > 0) {
    warnings.push(
      `Skill name contains ${discouraged.map((w) => `"${w}"`).join(', ')} — Anthropic's authoring guidance discourages vendor words in skill names.`,
    );
    warningCodes.push('skill_name_vendor_word');
  }
  const lineCount = body.split('\n').length;
  if (lineCount > BODY_SOFT_MAX_LINES) {
    warnings.push(
      `SKILL.md body is ${lineCount} lines — keep it under ${BODY_SOFT_MAX_LINES} for performance (every line is a recurring token cost). Move detail into one-level-deep references/.`,
    );
    warningCodes.push('skill_body_too_long');
  }
  return { warnings, warningCodes };
}

type SkillMdPatchResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: FmEditError };

export function patchSkillMd(
  text: string,
  patch: Readonly<Record<string, FrontmatterValue | null>>,
  options: {
    readonly body?: string;
    readonly listChanges?: FrontmatterListChanges;
    readonly pathSets?: readonly (readonly [path: readonly string[], value: FrontmatterValue])[];
  } = {},
): SkillMdPatchResult {
  const { fenced, body } = detectFmRegion(text);
  const patched = applyPatchToFm(fenced, patch, options.listChanges);
  if (!patched.ok) return { ok: false, error: patched.error };
  let next = patched.nextFenced;
  for (const [path, value] of options.pathSets ?? []) {
    const set = applyPathSetToFm(next, path, value);
    if (!set.ok) return { ok: false, error: set.error };
    next = set.nextFenced;
  }
  return { ok: true, text: prependFrontmatter(next, options.body ?? body) };
}

type UpstreamSkillMd =
  | { readonly kind: 'kept'; readonly text: string }
  | { readonly kind: 'no-frontmatter' }
  | { readonly kind: 'unkeepable'; readonly problem: string };

export function keysNotKeptWarning(name: string, problem: string): string {
  return `The frontmatter of ${name}'s SKILL.md ${problem}, so its other frontmatter keys were not kept: only its name and description were written. Fix the frontmatter at the source, then update the skill.`;
}

export function nameNotSetWarning(name: string, problem: string): string {
  return `The frontmatter of ${name}'s SKILL.md ${problem}, so its name could not be set to "${name}" and it was written as its source has it. Fix the frontmatter at the source, then update the skill.`;
}

export function keepUpstreamSkillMd(
  skillMd: string,
  name: string,
  description: string,
): UpstreamSkillMd {
  if (detectFmRegion(skillMd).fenced === '') return { kind: 'no-frontmatter' };
  const frontmatter = parseFrontmatterRecord(skillMd) ?? {};
  const patch = {
    ...(frontmatter.name === name ? {} : { name }),
    ...(typeof frontmatter.description === 'string' ? {} : { description }),
  };
  if (Object.keys(patch).length === 0) return { kind: 'kept', text: skillMd };
  const patched = patchSkillMd(skillMd, patch);
  return patched.ok
    ? { kind: 'kept', text: patched.text }
    : { kind: 'unkeepable', problem: fmEditProblemInWords(patched.error, 'cannot be updated') };
}

export function validateSkillMdFrontmatter(
  text: string,
  name: string,
): { ok: true } | { ok: false; error: { code: string; message: string } } {
  return validateFrontmatter(parseFrontmatterRecord(text) ?? {}, name);
}

export function validateName(
  name: string,
): { ok: true } | { ok: false; error: { code: string; message: string } } {
  if (typeof name !== 'string' || name.length === 0) {
    return { ok: false, error: { code: 'BAD_NAME', message: 'Skill name is required.' } };
  }
  if (name.length > NAME_MAX) {
    return {
      ok: false,
      error: { code: 'BAD_NAME', message: `Skill name must be ≤${NAME_MAX} characters.` },
    };
  }
  if (!SKILL_NAME_REGEX.test(name)) {
    return {
      ok: false,
      error: {
        code: 'BAD_NAME',
        message: `Skill name must match /^[a-z0-9-]+$/ (got: ${JSON.stringify(name)}). Lowercase letters, digits, hyphens — no slashes, dots, spaces, or uppercase.`,
      },
    };
  }
  return { ok: true };
}

function validateFrontmatter(
  fm: Readonly<Record<string, unknown>>,
  dirName: string,
): { ok: true } | { ok: false; error: { code: string; message: string } } {
  if (!fm || typeof fm !== 'object') {
    return {
      ok: false,
      error: {
        code: 'BAD_FRONTMATTER',
        message: 'Skill frontmatter (name, description) is required.',
      },
    };
  }
  if (typeof fm.name !== 'string' || fm.name.length === 0) {
    return {
      ok: false,
      error: { code: 'SKILL_NAME_REQUIRED', message: 'Skill frontmatter.name is required.' },
    };
  }
  if (fm.name !== dirName) {
    return {
      ok: false,
      error: {
        code: 'NAME_DIR_MISMATCH',
        message: `Skill frontmatter.name (${JSON.stringify(fm.name)}) must equal the skill directory name (${JSON.stringify(dirName)}).`,
      },
    };
  }
  if (containsXmlTag(fm.name)) {
    return {
      ok: false,
      error: {
        code: 'XML_TAG_IN_NAME',
        message: 'Skill frontmatter.name may not contain XML tags (`<...>`).',
      },
    };
  }
  if (typeof fm.description !== 'string') {
    return {
      ok: false,
      error: {
        code: 'SKILL_DESCRIPTION_REQUIRED',
        message:
          'Skill frontmatter.description must be a string — it is the primary triggering surface (when to use the skill).',
      },
    };
  }
  if (fm.description.length > DESCRIPTION_MAX) {
    return {
      ok: false,
      error: {
        code: 'DESCRIPTION_TOO_LONG',
        message: `Skill frontmatter.description must be ≤${DESCRIPTION_MAX} characters (got ${fm.description.length}).`,
      },
    };
  }
  if (containsXmlTag(fm.description)) {
    return {
      ok: false,
      error: {
        code: 'XML_TAG_IN_DESCRIPTION',
        message:
          'Skill frontmatter.description may not contain XML tags (`<...>`) — they break the Cowork parser and skill loader.',
      },
    };
  }
  return { ok: true };
}

function serializeFrontmatter(fm: SkillFrontmatter): string {
  return stringifyYaml({
    name: fm.name,
    description: fm.description,
    ...(fm.metadata !== undefined ? { metadata: fm.metadata } : {}),
  });
}
