import { expect, test } from 'vitest';
import { BRAIN_PAGE_GUIDANCE } from '../generated/tools/registry.ts';
import { isForwardedCall, withPageGuidance, wrotePage } from './page-guidance.ts';
import { FORWARDED_CALL_META_KEY } from './protocol.ts';

const receipt = (wrote: unknown[]) => ({
  content: [{ type: 'text' as const, text: '{}' }],
  structuredContent: { wrote },
});

test('a command that creates or updates a Markdown page counts as writing a page', () => {
  expect(wrotePage(receipt([{ path: '/notes/plan.md', op: 'create' }]))).toBe(true);
  expect(wrotePage(receipt([{ path: '/docs/guide.mdx', op: 'update' }]))).toBe(true);
});

test('a command that stores a large Markdown file as an asset and writes a page still counts', () => {
  expect(
    wrotePage(
      receipt([
        { path: '/notes/huge.md', op: 'create', kind: 'asset' },
        { path: '/notes/plan.md', op: 'update' },
      ]),
    ),
  ).toBe(true);
});

test('reads, deletes, moves and uploads do not count as writing a page', () => {
  expect(wrotePage(receipt([]))).toBe(false);
  expect(wrotePage(receipt([{ path: '/notes/old.md', op: 'delete' }]))).toBe(false);
  expect(wrotePage(receipt([{ path: '/notes/new.md', from: '/a.md', op: 'rename' }]))).toBe(false);
  expect(wrotePage(receipt([{ path: '/assets/chart.png', op: 'create', kind: 'asset' }]))).toBe(
    false,
  );
  expect(wrotePage(receipt([{ path: '/notes/huge.md', op: 'create', kind: 'asset' }]))).toBe(false);
  expect(wrotePage({ content: [] })).toBe(false);
});

test('the guidance is added as its own text block and never to an error', () => {
  const guided = withPageGuidance(receipt([]));
  expect(guided.content).toEqual([
    { type: 'text', text: '{}' },
    { type: 'text', text: BRAIN_PAGE_GUIDANCE },
  ]);
  expect(guided.structuredContent).toEqual({ wrote: [] });
  const error = { content: [{ type: 'text' as const, text: 'x' }], isError: true };
  expect(withPageGuidance(error)).toBe(error);
});

test('a call forwarded by another OpenKnowledge server is recognized from its metadata', () => {
  expect(isForwardedCall({ [FORWARDED_CALL_META_KEY]: true })).toBe(true);
  expect(isForwardedCall({})).toBe(false);
  expect(isForwardedCall(undefined)).toBe(false);
});
