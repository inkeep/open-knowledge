import { describe, expect, test } from 'vitest';
import {
  assertCloudDocumentSize,
  assertPageGrowth,
  CloudDocumentTooLargeError,
  PageTooLargeError,
  pageSizeRefusal,
} from './document-size.ts';

describe('cloud document size preflight', () => {
  test('refuses source text over the configured UTF-8 limit', () => {
    expect(() => assertCloudDocumentSize('x'.repeat(4_000), 100)).toThrow(
      CloudDocumentTooLargeError,
    );
  });
  test.each(['a'.repeat(100), 'é'.repeat(50)])('accepts the exact source-byte limit', (text) => {
    expect(() => assertCloudDocumentSize(text, 100)).not.toThrow();
    expect(() => assertCloudDocumentSize(`${text}a`, 100)).toThrow(CloudDocumentTooLargeError);
  });
});

describe('the page line on a folder edit', () => {
  test.each([
    { case: 'an edit that crosses the line', cloud: 'a'.repeat(90), local: 'b'.repeat(101) },
    { case: 'a new page over the line', cloud: '', local: 'b'.repeat(101) },
    {
      case: 'growth of a page already over the line',
      cloud: 'a'.repeat(120),
      local: 'b'.repeat(121),
    },
  ])('$case is refused with the line', ({ cloud, local }) => {
    expect(() => assertPageGrowth(cloud, local, 100)).toThrow(PageTooLargeError);
  });

  test.each([
    { case: 'an edit that lands on the line', cloud: 'a'.repeat(10), local: 'b'.repeat(100) },
    { case: 'shrinking a page over the line', cloud: 'a'.repeat(150), local: 'b'.repeat(120) },
  ])('$case is allowed', ({ cloud, local }) => {
    expect(() => assertPageGrowth(cloud, local, 100)).not.toThrow();
  });
});

describe('the size that decides whether a bound page edit can be pushed', () => {
  const LINE = 100;
  const CAP = 400;

  test.each([
    { case: 'one byte over the line', bytes: 101, cloud: 90 },
    { case: 'the same size as a cloud copy already over the line', bytes: 150, cloud: 150 },
    { case: 'past the document cap', bytes: 401, cloud: 90 },
    { case: 'far past the document cap', bytes: 600 * 1024 * 1024, cloud: 90 },
  ])('$case is refused with the page line', ({ bytes, cloud }) => {
    const refusal = pageSizeRefusal(bytes, cloud, LINE, CAP);
    expect(refusal).toBeInstanceOf(PageTooLargeError);
    expect(refusal).toMatchObject({ bytes, line: LINE });
  });

  test.each([
    { case: 'exactly on the line', bytes: 100, cloud: 90 },
    { case: 'a shrink of a cloud copy over the line', bytes: 149, cloud: 150 },
    { case: 'an empty file', bytes: 0, cloud: 90 },
  ])('$case is allowed', ({ bytes, cloud }) => {
    expect(pageSizeRefusal(bytes, cloud, LINE, CAP)).toBeUndefined();
  });

  test('a shrink of a cloud copy over the document cap that stays over it is refused with the cap', () => {
    const refusal = pageSizeRefusal(450, 500, LINE, CAP);
    expect(refusal).toBeInstanceOf(CloudDocumentTooLargeError);
    expect(refusal).toMatchObject({ bytes: 450, maxBytes: CAP });
  });

  test('the defaults are the 512 KiB page line and the 4 MiB document cap', () => {
    expect(pageSizeRefusal(512 * 1024, 0)).toBeUndefined();
    expect(pageSizeRefusal(512 * 1024 + 1, 0)).toMatchObject({ line: 512 * 1024 });
    expect(pageSizeRefusal(4 * 1024 * 1024 + 1, 5 * 1024 * 1024)).toMatchObject({
      maxBytes: 4 * 1024 * 1024,
    });
  });
});
