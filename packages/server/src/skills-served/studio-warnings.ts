import {
  SKILL_IMPORT_WARNING_CODES,
  type SkillImportWarningCode,
} from '@inkeep/openknowledge-core';
import {
  replyWarnings,
  type Warning,
  type WarningCode,
} from '@inkeep/openknowledge-core/public-api';

const STUDIO_WARNING_CODES: Readonly<Record<string, WarningCode>> = {
  skill_name_vendor_word: 'skill_name_vendor_word',
  skill_body_too_long: 'skill_body_too_long',
  skill_baseline_not_recorded: 'skill_baseline_not_recorded',
  no_description: 'skill_no_description',
  scripts_present: 'skill_scripts_present',
  no_targets: 'skill_no_targets',
  name_conflict: 'skill_name_conflict',
  skill_fork_name_unpatched: 'skill_fork_name_unpatched',
  place_path_invalid: 'skill_place_path_invalid',
  place_fork_refused: 'skill_place_fork_refused',
  links_not_permitted: 'skill_links_not_permitted',
  linked_folder: 'skill_linked_folder',
  skill_source_not_recorded: 'skill_source_not_recorded',
  skill_frontmatter_keys_dropped: 'skill_frontmatter_keys_dropped',
  skill_frontmatter_not_updated: 'skill_frontmatter_not_updated',
};

export function codedStudioWarnings(
  messages: readonly string[],
  codes: readonly string[],
  uncoded: WarningCode,
): Warning[] {
  return messages.map((detail, index) => {
    const code = codes[index];
    return {
      code: (code === undefined ? undefined : STUDIO_WARNING_CODES[code]) ?? uncoded,
      detail,
    };
  });
}

export function studioReplyWarnings(
  messages: readonly string[],
  codes: readonly string[],
  uncoded: WarningCode,
) {
  return replyWarnings(codedStudioWarnings(messages, codes, uncoded));
}

export const SOURCE_NOT_RECORDED = 'skill_source_not_recorded' as const;

const LEGACY_IMPORT_CODES: ReadonlySet<string> = new Set(SKILL_IMPORT_WARNING_CODES);

function isLegacyImportCode(code: string): code is SkillImportWarningCode {
  return LEGACY_IMPORT_CODES.has(code);
}

export function legacyReimportWarnings(entries: readonly Warning[]): {
  readonly warnings: string[];
  readonly warningCodes: SkillImportWarningCode[];
} {
  return {
    warnings: entries.map(({ detail }) => detail),
    warningCodes: entries.map(({ code }) => code).filter(isLegacyImportCode),
  };
}
