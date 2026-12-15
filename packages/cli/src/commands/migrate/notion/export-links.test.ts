import { join } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { makeTree } from './mktree.test-helper.ts';
import { buildPlan } from './plan.ts';

const tempDir = createTempDirFactory(afterAll);
const id = '11111111111111111111111111111111';

test('rewrites brain-root links from nested pages and leaves network paths alone', () => {
  const root = makeTree(tempDir('ok-root-link-'), {
    [`Guide ${id}.md`]: '# Guide',
    'Work/Home.md': `[doc](/Guide%20${id}.md#details) [web](//host/file.md)`,
  });
  const plan = buildPlan(root, { stripIds: true });
  expect(plan.report.unresolvedLinks).toEqual([]);
  expect(plan.changes).toContainEqual(
    expect.objectContaining({
      path: join(root, 'Work/Home.md'),
      content: '[doc](/Guide.md#details) [web](//host/file.md)',
    }),
  );
});

test('escapes a literal percent together with parentheses in a filename', () => {
  const root = makeTree(tempDir('ok-percent-'), {
    [`Home ${id}.md`]: '[doc](100%(draft).md)',
    '100%(draft).md': '# Draft',
  });
  expect(buildPlan(root).changes.map((change) => change.content)).toEqual([
    '[doc](100%25%28draft%29.md)',
  ]);
});

test('never splits a display equation at its internal blank lines', () => {
  const line = 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT / 2 + 1);
  const name = `Equation ${id}.md`;
  const root = makeTree(tempDir('ok-equation-'), { [name]: `$$\n${line}\n\n${line}\n$$` });
  const plan = buildPlan(root);
  expect(plan.report.unsplittable).toEqual([join(root, name)]);
  expect(plan.changes).toEqual([]);
});
