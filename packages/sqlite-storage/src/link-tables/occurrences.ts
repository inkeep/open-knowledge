import type { RawLink } from '@inkeep/openknowledge-server/storage-runtime';

type ResolvableLink = Exclude<RawLink, { readonly form: 'external' }>;

export type StoredOccurrence =
  | readonly [form: 0 | 1, target: string, anchor: string | null]
  | readonly [form: 2, href: string]
  | readonly [form: 3, tag: string, src: string];

const FORM_CODE = { wiki: 0, asset: 1, markdown: 2, jsx: 3 } as const satisfies Record<
  ResolvableLink['form'],
  number
>;

function storedOccurrence(link: RawLink): StoredOccurrence | undefined {
  switch (link.form) {
    case 'wiki':
    case 'asset':
      return [FORM_CODE[link.form], link.target, link.anchor];
    case 'markdown':
      return [FORM_CODE.markdown, link.href];
    case 'jsx':
      return [FORM_CODE.jsx, link.tag, link.src];
    case 'external':
      return undefined;
    default:
      return assertNeverRawLink(link);
  }
}

function assertNeverRawLink(link: never): never {
  throw new Error(`Unhandled raw link form: ${JSON.stringify(link)}`);
}

export function storedOccurrences(raw: readonly RawLink[]): StoredOccurrence[] {
  const stored: StoredOccurrence[] = [];
  for (const link of raw) {
    const occurrence = storedOccurrence(link);
    if (occurrence !== undefined) stored.push(occurrence);
  }
  return stored;
}

export function linksOfOccurrences(stored: readonly StoredOccurrence[]): ResolvableLink[] {
  return stored.map((occurrence): ResolvableLink => {
    if (occurrence[0] === 2) return { form: 'markdown', href: occurrence[1], snippet: null };
    if (occurrence[0] === 3)
      return { form: 'jsx', tag: occurrence[1], src: occurrence[2], snippet: null };
    return {
      form: occurrence[0] === 0 ? 'wiki' : 'asset',
      target: occurrence[1],
      anchor: occurrence[2],
      snippet: null,
    };
  });
}
