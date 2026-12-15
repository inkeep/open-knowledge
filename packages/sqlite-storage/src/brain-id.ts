import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';

export class InvalidBrainIdError extends Error {
  readonly raw: string;

  constructor(raw: string) {
    super(
      `A brain id must be safe to use as one path segment, got ${JSON.stringify(raw)}; storage keys and object prefixes are named from it`,
    );
    this.name = 'InvalidProjectIdError';
    this.raw = raw;
  }
}

export function parseBrainId(raw: string): string {
  if (!isSafePathSegment(raw)) throw new InvalidBrainIdError(raw);
  return raw;
}

export function isCanonicalBrainId(value: unknown): value is string {
  return typeof value === 'string' && isSafePathSegment(value);
}
