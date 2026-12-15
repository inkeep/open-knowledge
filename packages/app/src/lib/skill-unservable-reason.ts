import {
  readSkillUnservableReason,
  type SkillUnservableReason,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { t } from '@lingui/core/macro';

export function skillUnservableReasonText(reason: SkillUnservableReason): string;
export function skillUnservableReasonText(reason: string): string | undefined;
export function skillUnservableReasonText(reason: string): string | undefined {
  switch (readSkillUnservableReason(reason)) {
    case undefined:
      return undefined;
    case 'reserved_name':
      return t`it was not installed by OpenKnowledge`;
    case 'name_missing':
      return t`SKILL.md has no name`;
    case 'description_missing':
      return t`SKILL.md has no description`;
    case 'name_invalid':
      return t`the name breaks the Agent Skills naming rules`;
    case 'name_mismatch':
      return t`the folder name differs from the name in SKILL.md`;
    case 'description_too_long':
      return t`the description is over 1024 characters`;
    case 'license_invalid':
      return t`license must be nonblank text`;
    case 'compatibility_invalid':
      return t`compatibility must be text of 1 to 500 characters`;
    case 'metadata_invalid':
      return t`metadata must map text keys to text values`;
    case 'allowed_tools_invalid':
      return t`allowed-tools must be nonblank text`;
    case 'binary_asset':
      return t`the folder holds a binary file`;
    case 'too_many_files':
      return t`the folder holds more than 512 files`;
    case 'too_large':
      return t`the folder is larger than 16 MiB`;
  }
}

export function skillUnservableBadge(reason: string): {
  text: string;
  title: string;
} {
  const reasonText = skillUnservableReasonText(reason);
  return {
    text: t`Not on MCP`,
    title:
      reasonText === undefined
        ? t`Agents connected over MCP don't get this skill.`
        : t`Agents connected over MCP don't get this skill: ${reasonText}`,
  };
}
