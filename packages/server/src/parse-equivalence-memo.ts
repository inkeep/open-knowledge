import { createHash } from 'node:crypto';
import type { DocParseSurface } from './doc-canonicalizer.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('parse-equivalence-memo');

export const PARSE_EQUIVALENCE_VERDICT_KEY_PREFIX = 'parse-equivalence:v1:';
const VERDICTS_KEPT_PER_DOCUMENT = 4;

export interface ParseEquivalenceVerdictStore {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
}

export type RememberedParseVerdict = 'parse-equivalent' | 'diverges' | 'rebuilt-no-change';

const RECALL_ORDER: readonly RememberedParseVerdict[] = [
  'parse-equivalent',
  'rebuilt-no-change',
  'diverges',
];

export interface ParseEquivalenceMemo {
  recall(
    documentPath: string,
    source: string,
    rendered: string,
  ): RememberedParseVerdict | undefined;
  remember(
    documentPath: string,
    source: string,
    rendered: string,
    verdict: RememberedParseVerdict,
  ): void;
}

type ParseLookups = Omit<DocParseSurface, 'documentPath'>;

export function watchEmbedLookups({ resolveEmbed, resolveSize }: ParseLookups): {
  readonly resolvers: ParseLookups;
  consulted(): boolean;
} {
  let consulted = false;
  const resolvers: { readonly [K in keyof Required<ParseLookups>]: ParseLookups[K] } = {
    resolveEmbed:
      resolveEmbed &&
      ((basename, sourcePath) => {
        consulted = true;
        return resolveEmbed(basename, sourcePath);
      }),
    resolveSize:
      resolveSize &&
      ((basename, sourcePath) => {
        consulted = true;
        return resolveSize(basename, sourcePath);
      }),
  };
  return { resolvers, consulted: () => consulted };
}

function framed(hash: ReturnType<typeof createHash>, value: string) {
  return hash.update(`${value.length}:`).update(value);
}

const keyOf = (documentPath: string): string =>
  `${PARSE_EQUIVALENCE_VERDICT_KEY_PREFIX}${createHash('sha256').update(documentPath).digest('base64url')}`;

export function createParseEquivalenceMemo(
  store: ParseEquivalenceVerdictStore,
  codeVersion: string,
  rebuildCodeVersion?: string,
): ParseEquivalenceMemo {
  const digestOf = (codes: readonly string[], source: string, rendered: string): string =>
    framed(
      framed(
        codes.reduce((hash, code) => framed(hash, code), createHash('sha256')),
        source,
      ),
      rendered,
    ).digest('base64url');

  const entriesOf = (
    source: string,
    rendered: string,
  ): { readonly [V in RememberedParseVerdict]: string | undefined } => {
    const parsed = digestOf([codeVersion], source, rendered);
    return {
      'parse-equivalent': parsed,
      diverges: `diverges:${parsed}`,
      'rebuilt-no-change':
        rebuildCodeVersion === undefined
          ? undefined
          : `rebuilt-no-change:${digestOf([codeVersion, rebuildCodeVersion], source, rendered)}`,
    };
  };

  const kept = (documentPath: string): readonly string[] => {
    try {
      const value = store.get(keyOf(documentPath));
      return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === 'string')
        : [];
    } catch (err) {
      log.warn({ documentPath, err }, 'Could not read the remembered parse-equivalence verdicts');
      return [];
    }
  };

  return {
    recall(documentPath, source, rendered) {
      const entries = entriesOf(source, rendered);
      const verdicts = kept(documentPath);
      return RECALL_ORDER.find((verdict) => {
        const entry = entries[verdict];
        return entry !== undefined && verdicts.includes(entry);
      });
    },
    remember(documentPath, source, rendered, verdict) {
      const entries = entriesOf(source, rendered);
      const entry = entries[verdict];
      if (entry === undefined) return;
      const verdicts = kept(documentPath);
      const forThisPair = new Set(Object.values(entries));
      try {
        store.put(
          keyOf(documentPath),
          [entry, ...verdicts.filter((other) => !forThisPair.has(other))].slice(
            0,
            VERDICTS_KEPT_PER_DOCUMENT,
          ),
        );
      } catch (err) {
        log.warn({ documentPath, err }, 'Could not remember a parse-equivalence verdict');
      }
    },
  };
}
