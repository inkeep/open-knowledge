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

function either(words: readonly string[]): string {
  return words.length < 2
    ? (words[0] ?? '')
    : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

export function idFormsDescription(...kinds: readonly [DescribedKind, ...DescribedKind[]]): string {
  const prefixes = either(kinds.map((kind) => `\`${RESOURCE_ID_PREFIXES[kind]}\``));
  return `Opaque; new IDs start with ${prefixes}.`;
}

export const STABLE_DOCUMENT_ID_DESCRIPTION = `Document ID, preserved on rename. ${idFormsDescription('document')}`;
