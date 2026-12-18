import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { isHiddenPath, type PathRefusal } from '@inkeep/openknowledge-core/util/doc-name';
import { t } from '@lingui/core/macro';
import type { SeparatorRefusal } from './path-input';

export function pathInputError(refusal: PathRefusal | SeparatorRefusal): string {
  const name = escapeNameForDisplay(refusal.segment);
  switch (refusal.reason) {
    case 'empty':
      return t`Name cannot be empty`;
    case 'absolute':
      return t`Path cannot start with "/"`;
    case 'separator':
      return t`Remove the slash from the name.`;
    case 'traversal':
      return t`Replace “${name}” with a file or folder name.`;
    case 'missing-title':
      return t`Add a name before “${name}”.`;
    case 'device-name':
      return t`Windows reserves “${name}”. Choose another name.`;
    case 'reserved-character': {
      const characters = '< > : " \\ | ? *';
      return t`Remove any of ${characters} from “${name}”.`;
    }
    case 'control-character':
    case 'invalid-unicode':
      return t`Remove invalid characters from “${name}”.`;
    case 'too-long':
      return t`Shorten “${name}” to 255 bytes or fewer.`;
    case 'whitespace':
    case 'trailing-dot-or-space':
      return t`Remove surrounding spaces or the final dot from “${name}”.`;
  }
}

export function pathInputHint(
  path: string,
  changed: boolean,
  hidden = isHiddenPath(path),
): string | null {
  const name = escapeNameForDisplay(path);
  if (hidden)
    return t`“${name}” is hidden by default. Open it by link or turn on “Show hidden files” where available.`;
  return changed ? t`Save as “${name}”` : null;
}
