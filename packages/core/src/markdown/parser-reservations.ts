import type { JSONContent } from '@tiptap/core';
import {
  protectFromMdx,
  R23_GUARD_SUBSTITUTIONS,
  R23_SENTINEL_ESCAPE_SUBSTITUTIONS,
  restoreFromMdxString,
} from './autolink-void-html-guard.ts';
import {
  BACKSLASH_GUARD_SUBSTITUTIONS,
  encodeBackslashEscapes,
  restoreBackslashEscapes,
} from './backslash-escape-guard.ts';
import {
  ENTITY_REF_GUARD_SUBSTITUTIONS,
  encodeEntityRefs,
  restoreEntityRefs,
} from './entity-ref-guard.ts';
import { restoreProtectedFields } from './protected-fields.ts';
import { TYPED_WS_REF_PUA } from './to-markdown-handlers.ts';

type GuardSubstitutions = ReadonlyArray<{ from: string; to: string }>;

type ParserMutationSource =
  | {
      mode: 'protecting';
      protect: (source: string) => string;
      restore: (protectedSource: string) => string;
      reservations: GuardSubstitutions;
    }
  | {
      mode: 'serializer-only';
      protect?: never;
      restore?: never;
      reservations: ReadonlyArray<{ to: string }>;
    };

export const PARSER_MUTATION_SOURCES: readonly ParserMutationSource[] = [
  {
    mode: 'protecting',
    protect: encodeBackslashEscapes,
    restore: restoreBackslashEscapes,
    reservations: BACKSLASH_GUARD_SUBSTITUTIONS,
  },
  {
    mode: 'protecting',
    protect: protectFromMdx,
    restore: restoreFromMdxString,
    reservations: R23_SENTINEL_ESCAPE_SUBSTITUTIONS,
  },
  {
    mode: 'protecting',
    protect: encodeEntityRefs,
    restore: restoreEntityRefs,
    reservations: ENTITY_REF_GUARD_SUBSTITUTIONS,
  },
  {
    mode: 'serializer-only',
    reservations: [{ to: TYPED_WS_REF_PUA }],
  },
];

const MUTATING_PARSER_RESERVATIONS: ReadonlySet<string> = new Set(
  PARSER_MUTATION_SOURCES.flatMap(({ reservations }) => reservations.map(({ to }) => to)),
);

const PARSER_PLACEHOLDERS: ReadonlySet<string> = new Set([
  ...R23_GUARD_SUBSTITUTIONS.map(({ to }) => to),
  ...MUTATING_PARSER_RESERVATIONS,
]);

function protectWithMutationSource(
  protectedSource: string,
  mutationSource: ParserMutationSource,
): string {
  switch (mutationSource.mode) {
    case 'protecting':
      return mutationSource.protect(protectedSource);
    case 'serializer-only':
      return protectedSource;
  }
}

function restoreWithMutationSource(
  protectedSource: string,
  mutationSource: ParserMutationSource,
): string {
  switch (mutationSource.mode) {
    case 'protecting':
      return mutationSource.restore(protectedSource);
    case 'serializer-only':
      return protectedSource;
  }
}

export function protectParserSource(source: string): string {
  return PARSER_MUTATION_SOURCES.reduce(protectWithMutationSource, source);
}

export function restoreParserSource(protectedSource: string): string {
  return PARSER_MUTATION_SOURCES.reduceRight(restoreWithMutationSource, protectedSource);
}

export function restoreParserDocument(doc: JSONContent): JSONContent {
  return restoreProtectedFields(doc, restoreParserSource);
}

export function isMutatingParserReservation(value: string): boolean {
  return MUTATING_PARSER_RESERVATIONS.has(value);
}

export function isParserPlaceholder(character: string): boolean {
  return PARSER_PLACEHOLDERS.has(character);
}
