import type { SourceSpec } from '@inkeep/openknowledge-core/skills-catalog';
import { isAllowedGitUrl } from './local-op-security.ts';

export const GIT_URL_NOT_ALLOWED = 'Git URL protocol is not allowed.';

export function isDisallowedGitSpec(spec: SourceSpec): boolean {
  return spec.kind === 'git' && !isAllowedGitUrl(spec.url);
}
