import { describe, expect, test } from 'vitest';
import { sharedFileTarget } from './shared-file-target';

describe('sharedFileTarget', () => {
  test('reads the workspace, brain and page from a shared file page path', () => {
    expect(sharedFileTarget('/review-crew/handbook/~/guides/pricing-faq')).toEqual({
      workspace: 'review-crew',
      brain: 'handbook',
      hash: '/guides/pricing-faq',
    });
  });

  test('reads a root page named like an app view from its escaped page path', () => {
    expect(sharedFileTarget('/review-crew/handbook/~/-/settings')).toEqual({
      workspace: 'review-crew',
      brain: 'handbook',
      hash: '/settings',
    });
  });

  test('reads the page from an older shared file path with the page after #', () => {
    expect(sharedFileTarget('/review-crew/handbook#/guides/pricing-faq')).toEqual({
      workspace: 'review-crew',
      brain: 'handbook',
      hash: '/guides/pricing-faq',
    });
  });

  test('accepts the trailing slash before the page', () => {
    expect(sharedFileTarget('/review-crew/handbook/#/guides/pricing-faq')).toEqual({
      workspace: 'review-crew',
      brain: 'handbook',
      hash: '/guides/pricing-faq',
    });
  });

  test('keeps the page address exactly as the server encoded it', () => {
    expect(sharedFileTarget('/review-crew/handbook#/sec%23ret/Q4%20plan')?.hash).toBe(
      '/sec%23ret/Q4%20plan',
    );
  });

  test.each([
    ['a path with no page', '/review-crew/handbook'],
    ['a path with an empty page', '/review-crew/handbook#'],
    ['a path missing the project', '/review-crew#/guides/pricing-faq'],
    ['a path with extra segments', '/review-crew/handbook/extra#/guides/pricing-faq'],
    ['a page address with a malformed escape', '/review-crew/handbook#/guides/%ZZ'],
    ['a page address that climbs out of its folder', '/review-crew/handbook#/guides/%2E%2E/x'],
    ['an attachment address', '/review-crew/handbook#/__asset__/x.png'],
  ])('has no target for %s', (_, path) => {
    expect(sharedFileTarget(path)).toBeNull();
  });
});
