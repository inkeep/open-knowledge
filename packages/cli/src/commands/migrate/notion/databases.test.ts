import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { makeTree as populateTree, read } from './mktree.test-helper.ts';
import { applyPlan, buildPlan } from './plan.ts';

const makeTempDir = createTempDirFactory(afterAll);
const id = '11111111111111111111111111111111';

function makeTree(files: Record<string, string>) {
  return populateTree(makeTempDir('ok-notion-database-'), files);
}

describe('Notion database pages', () => {
  test.each(['One,a"b"c\nTwo,ok', 'One,a"b\nTwo,c"d', 'One,"quoted"tail\nTwo,ok'])(
    'preserves the CSV when quotes are misplaced in %j',
    (rows) => {
      const csv = `Name,Detail\n${rows}`;
      const root = makeTree({ 'Work_all.csv': csv });
      const plan = buildPlan(root, { removeCsv: true });
      expect(plan.report.malformedCsvs).toEqual([join(root, 'Work_all.csv')]);
      applyPlan(plan);
      expect(read(root, 'Work_all.csv')).toBe(csv);
    },
  );

  test('keeps copied property links relative to their row pages even with a same-named file beside the table', () => {
    const root = makeTree({
      'Work_all.csv': 'Name,Notes\nOne,',
      'Work/One.md':
        '# One\n\nNotes: [details](More%20info.md#top) and ![image](../photo.png) and [site](https://example.com)',
      'Work/More info.md': '# Right',
      'More info.md': '# Wrong',
      'photo.png': 'picture',
    });
    applyPlan(buildPlan(root));
    expect(read(root, 'Work.md')).toContain(
      '[details](Work/More%20info.md#top) and ![image](photo.png) and [site](https://example.com)',
    );
    expect(buildPlan(root, { removeCsv: true }).deletions).toEqual([join(root, 'Work_all.csv')]);
  });

  test('heading evidence outweighs more distinct statuses matching only filenames', () => {
    const root = makeTree({
      'Tasks_all.csv': 'Status,Task\nReady,One\nDone,Two',
      'Tasks/Alpha.md': '# One',
      'Tasks/Ready.md': 'Body without heading',
      'Tasks/Done.md': 'Another body without heading',
    });
    applyPlan(buildPlan(root));
    expect(read(root, 'Tasks.md')).toContain('| Ready | [One](Tasks/Alpha.md) |\n| Done | Two |');
  });

  test('only uses filename fallback when there is no heading evidence for any column', () => {
    const root = makeTree({
      'Tasks_all.csv': 'Status,Task\nReady,One\nDone,Two\nLater,Missing',
      'Tasks/One.md': 'Body without heading',
      'Tasks/Two.md': 'Another body without heading',
    });
    const plan = buildPlan(root);
    expect(plan.report.rowsLinked).toBe(2);
    expect(plan.report.unmatchedRows).toMatchObject([{ title: 'Missing', reason: 'no-match' }]);
  });

  test('leaves duplicate filename matches unresolved without corroborating evidence', () => {
    const root = makeTree({
      'Tasks_all.csv': 'Task\nOne',
      [`Tasks/One ${id}.md`]: 'Body without heading',
      'Tasks/One.md': 'Another body without heading',
    });
    expect(buildPlan(root).report.unmatchedRows).toMatchObject([
      { title: 'One', reason: 'ambiguous' },
    ]);
  });

  test('does not append the same table again when a split overview already links to its continuation', () => {
    const page = `Work ${id}.md`;
    const root = makeTree({
      [`Work ${id}_all.csv`]: 'Task\nOne',
      [page]: `# Work\n\n[One](Work/One.md)\n\n${'a'.repeat(300_000)}\n\n${'b'.repeat(300_000)}\n`,
      'Work/One.md': '# One',
    });
    const first = buildPlan(root);
    expect(first.report.splitParts).toHaveLength(1);
    applyPlan(first);
    expect(read(root, `Work ${id} - part 2.md`)).toContain('| Task |');
    const second = buildPlan(root, { removeCsv: true });
    expect(second.changes).toEqual([]);
    expect(second.deletions).toEqual([]);
    expect(second.report.skippedTables).toEqual([join(root, page)]);
  });
});
