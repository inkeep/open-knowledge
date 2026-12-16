import { type PathRefusal, validateDestinationPath } from '../path-validation.ts';

export {
  type DestinationPathResult,
  hasControlCharacter,
  type PathRefusal,
  validateDestinationPath,
} from '../path-validation.ts';

const destinationAdvice: Record<PathRefusal['reason'], string> = {
  absolute: 'Use a relative path without a leading slash.',
  empty: 'Give each part of the path a name. Remove repeated or trailing slashes.',
  traversal: 'Replace "." or ".." with a name.',
  whitespace: 'Remove leading and trailing spaces.',
  'control-character': 'Remove control characters.',
  'reserved-character': 'Remove any of < > : " \\ | ? * from the name.',
  'device-name': 'Choose a name that Windows does not reserve for a device.',
  'trailing-dot-or-space': 'Remove the final dot or space.',
  'too-long': 'Shorten the name to 255 UTF-8 bytes or fewer.',
  'invalid-unicode': 'Use valid Unicode text.',
  'missing-title': 'Give the page a name before the extension.',
};

export function destinationMessage(refusal: PathRefusal): string {
  const component = refusal.segment ? ` ${JSON.stringify(refusal.segment)}` : '';
  return `Invalid path component${component}. ${destinationAdvice[refusal.reason]}`;
}

export function validateDocName(name: string): { ok: true } | { ok: false; reason: string } {
  const result = validateDestinationPath(name);
  return result.ok
    ? { ok: true }
    : {
        ok: false,
        reason: destinationMessage(result),
      };
}

export function isValidDocName(name: string): boolean {
  return validateDocName(name).ok;
}

export const HIDDEN_CONFIG_BASENAMES: ReadonlySet<string> = new Set(['opencode.json']);

const PROJECT_SKILL_BUNDLE_PATH_RE = /^\.[A-Za-z0-9_-]+\/skills\/[^/]+\/.+$/;

export function isProjectSkillBundlePath(name: string): boolean {
  return PROJECT_SKILL_BUNDLE_PATH_RE.test(name);
}

export function isHiddenDocName(name: string): boolean {
  if (isProjectSkillBundlePath(name)) return false;
  if (name.split('/').some((segment) => segment.startsWith('.'))) return true;
  return HIDDEN_CONFIG_BASENAMES.has(name.slice(name.lastIndexOf('/') + 1));
}
