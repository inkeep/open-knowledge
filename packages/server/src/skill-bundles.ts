import {
  OPENKNOWLEDGE_WRITE_SKILL_NAME,
  RESERVED_PROJECT_SKILL_NAME,
} from '@inkeep/openknowledge-core';

export type BundleId = 'discovery' | 'write-skill';

export const BUNDLE_SKILL_NAME: Record<BundleId, string> = {
  discovery: RESERVED_PROJECT_SKILL_NAME,
  'write-skill': OPENKNOWLEDGE_WRITE_SKILL_NAME,
};

export const INTERNAL_BUNDLE_SKILL_NAMES: ReadonlySet<string> = new Set(
  Object.values(BUNDLE_SKILL_NAME),
);

export const HOSTED_READ_ONLY_SKILL_NAMES: ReadonlySet<string> = new Set([
  BUNDLE_SKILL_NAME.discovery,
]);

export function reservedBuiltinSkillTitle(name: string): string {
  const readOnly = `"${name}" is one of OpenKnowledge's own skills, so it is read-only here.`;
  if (name !== BUNDLE_SKILL_NAME.discovery) return readOnly;
  return `${readOnly} To delete an older copy from this brain, open it in Skills Studio and click Remove. To add it to an AI tool on this computer, use Settings > Agent connections in the desktop app.`;
}

export function isInternalBundleSkillName(name: string): boolean {
  return INTERNAL_BUNDLE_SKILL_NAMES.has(name);
}

export const BUNDLE_IDS = Object.keys(BUNDLE_SKILL_NAME) as BundleId[];

export const USER_GLOBAL_BUNDLE_IDS = ['discovery'] as const satisfies readonly BundleId[];

export function isUserGlobalOnlyBundleSkillName(name: string): boolean {
  return isInternalBundleSkillName(name) && name !== RESERVED_PROJECT_SKILL_NAME;
}

export const ONBOARDING_BUNDLE_IDS = ['discovery'] as const satisfies readonly BundleId[];

export function bundleSkillMdPath(id: BundleId): string {
  return `packages/server/assets/skills/${id}/SKILL.md`;
}
