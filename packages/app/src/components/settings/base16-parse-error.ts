import type { Base16ParseError } from '@inkeep/openknowledge-core/theme/base16';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';

type Translate = (message: MessageDescriptor) => string;

export function describeParseError(error: Base16ParseError, translate: Translate): string {
  switch (error.kind) {
    case 'unparseable':
      return error.line === undefined
        ? translate(msg`That doesn’t parse as YAML or JSON.`)
        : translate(msg`That doesn’t parse as YAML or JSON — check line ${error.line}.`);
    case 'not-a-scheme':
      return translate(msg`That parsed, but it isn’t a base16 theme.`);
    case 'missing-slots':
      return translate(msg`Missing ${error.slots.length} slot(s): ${error.slots.join(', ')}`);
    case 'bad-hex':
      return translate(msg`Not a hex color: ${error.slots.join(', ')}`);
  }
}
