import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { tokenizePropertyInlineLinks } from './property-inline-link-tokens';

const readerModules = ['/components/property-inline-link-tokens.ts', '/markdown/inline-link.ts'];

test('property values with many unclosed link titles keep tokenizing work linear', async () => {
  const measureWork = await startWorkProfiler(Session, (url) =>
    readerModules.some((module) => url.endsWith(module)),
  );
  const small = '[a](x ('.repeat(128);
  const large = '[a](x ('.repeat(512);
  const smallRead = await measureWork(() => tokenizePropertyInlineLinks(small));
  const largeRead = await measureWork(() => tokenizePropertyInlineLinks(large));
  expect(smallRead.result).toEqual([{ type: 'text', value: small }]);
  expect(largeRead.result).toEqual([{ type: 'text', value: large }]);
  expect(largeRead.ran).toContain('tokenizePropertyInlineLinks');
  expect(largeRead.ran).toContain('findParenTitleStop');
  expect(largeRead.work).toBeGreaterThan(smallRead.work);
  expect(largeRead.work / smallRead.work).toBeLessThanOrEqual((large.length / small.length) ** 1.5);
});
