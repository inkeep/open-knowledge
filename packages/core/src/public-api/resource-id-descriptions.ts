import { RESOURCE_ID_PREFIXES } from '../resource-ids.ts';

type DescribedKind =
  | 'brain'
  | 'document'
  | 'folder'
  | 'asset'
  | 'symlink'
  | 'upload'
  | 'folderSyncBinding'
  | 'folderSyncBatch'
  | 'publishedPage'
  | 'siteSnapshot'
  | 'brainOperation'
  | 'commentThread'
  | 'invitation';

const UNPREFIXED_FORMS: Partial<Record<DescribedKind, string>> = {
  invitation: 'an unprefixed ID',
};

function either(words: readonly string[]): string {
  return words.length < 2
    ? (words[0] ?? '')
    : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

export function idFormsDescription(...kinds: readonly [DescribedKind, ...DescribedKind[]]): string {
  const prefixes = either(kinds.map((kind) => `\`${RESOURCE_ID_PREFIXES[kind]}\``));
  const unprefixed = either([...new Set(kinds.map((kind) => UNPREFIXED_FORMS[kind] ?? 'a UUID'))]);
  return `Prefixed ${prefixes} ID, or ${unprefixed}.`;
}

export const STABLE_DOCUMENT_ID_DESCRIPTION = `Document ID, preserved on rename. ${idFormsDescription('document')}`;
