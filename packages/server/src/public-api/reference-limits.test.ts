import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { publicApiOpenApiDocument } from '@inkeep/openknowledge-core/public-api-openapi';
import { implement } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import { isValidRequestId } from '../http/fetch-request-id.ts';
import { MAX_BODY_BYTES } from '../http/request-body-policy.ts';
import { publicApiDefaultTimeoutMs } from './handler.ts';

interface PublishedOperation {
  readonly 'x-openknowledge'?: { readonly effect?: string };
}

const published = publicApiOpenApiDocument as {
  readonly info: { readonly description: string };
  readonly tags: readonly { readonly description?: string }[];
  readonly paths: Readonly<Record<string, Readonly<Record<string, PublishedOperation>>>>;
};
const reference = [
  published.info.description,
  ...published.tags.map((tag) => tag.description),
].join('\n\n');

function stated(pattern: RegExp): RegExpExecArray {
  const match = pattern.exec(reference);
  if (match === null) throw new Error(`The published reference no longer matches ${pattern}`);
  return match;
}

function notCalled(): never {
  throw new Error('not called');
}

const ALLOWED_ID_CHARACTERS = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...'abcdefghijklmnopqrstuvwxyz',
  ...'0123456789',
  '.',
  '_',
  '-',
];

describe('the published /v1 reference states the limits the server enforces', () => {
  test('the body limit', () => {
    const [, mebibytes] = stated(/\| Brain operation \| (\d+(?:\.\d+)?) MiB \|/);
    expect(Number(mebibytes) * 1024 * 1024).toBe(MAX_BODY_BYTES);
  });

  test('the client timeout guidance covers the GET and QUERY brain read deadline', () => {
    const [, seconds] = stated(/(\d+) seconds for brain reads/);
    const deadlineMs = Number(seconds) * 1000;
    const served = implement({
      search: publicApiContract.brains.search,
      get: publicApiContract.brains.documents.get,
      update: publicApiContract.brains.settings.update,
    });
    expect({
      searchEffect:
        published.paths['/v1/brains/{brainId}/search']?.query?.['x-openknowledge']?.effect,
      search: publicApiDefaultTimeoutMs(served.search.handler(notCalled)),
      get: publicApiDefaultTimeoutMs(served.get.handler(notCalled)),
    }).toEqual({ searchEffect: 'read', search: deadlineMs, get: deadlineMs });
    expect(publicApiDefaultTimeoutMs(served.update.handler(notCalled))).not.toBe(deadlineMs);
  });

  test('the request ID format', () => {
    const [, shortestText, longestText] = stated(
      /`x-request-id`[^\n]+Use (\d+) to (\d+) letters, digits, `\.`, `_` or `-`/,
    );
    const shortest = Number(shortestText);
    const longest = Number(longestText);
    const lengths = {
      shortest: isValidRequestId('a'.repeat(shortest)),
      belowShortest: shortest > 0 && isValidRequestId('a'.repeat(shortest - 1)),
      longest: isValidRequestId('a'.repeat(longest)),
      aboveLongest: isValidRequestId('a'.repeat(longest + 1)),
    };
    expect(lengths).toEqual({
      shortest: true,
      belowShortest: false,
      longest: true,
      aboveLongest: false,
    });
    const printable = Array.from({ length: 0x7f - 0x20 }, (_, index) =>
      String.fromCharCode(0x20 + index),
    );
    expect(printable.filter((character) => isValidRequestId(character))).toEqual(
      [...ALLOWED_ID_CHARACTERS].sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0)),
    );
  });
});
