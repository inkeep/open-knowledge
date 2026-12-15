import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { walkFiles } from './fs-walk.ts';
import { makeTree as populateTree, read } from './mktree.test-helper.ts';
import { applyPlan, buildPlan } from './plan.ts';

const makeTempDir = createTempDirFactory(afterAll);

function makeTree(files: Parameters<typeof populateTree>[1]): string {
  return populateTree(makeTempDir('ok-migrate-'), files);
}

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const ID = 'abcdef0123456789abcdef0123456789';
const HOME = 'fedcba9876543210fedcba9876543210';
const R1 = '11111111111111111111111111111111';
const R2 = '22222222222222222222222222222222';

function notionExport(): string {
  return makeTree({
    [`Home ${HOME}.md`]: [
      '# Home',
      '',
      `See [Content Plan](Content%20Plan%20${ID}.md).`,
      '',
      `Raw rows: [Content Plan data](Content%20Plan%20${ID}_all.csv).`,
      '',
      `[](data:image/png;base64,${PNG})`,
      '',
      '<aside>',
      '👋 Welcome!',
      '</aside>',
      '',
    ].join('\n'),
    [`Content Plan ${ID}.md`]: `# Content Plan\n\n[Content Plan](Content%20Plan%20${ID}_all.csv)\n`,
    [`Content Plan ${ID}_all.csv`]:
      'Headline,Status,Note\n"Alpha (v1)",Done,"line1\nline2"\n"Beta",Todo,"a | b"\n',
    [`Content Plan/Alpha v1 ${R1}.md`]: [
      '# Alpha (v1)',
      '',
      'Status: Done',
      'Note: line1',
      '',
      '## Body',
      '',
      'Has a real body.',
      '',
    ].join('\n'),
    [`Content Plan/Beta ${R2}.md`]: '# Beta\n\nStatus: Todo\n',
  });
}

function snapshot(root: string): Map<string, Buffer> {
  const snap = new Map<string, Buffer>();
  for (const f of walkFiles(root)) snap.set(f.slice(root.length), readFileSync(f));
  return snap;
}

describe('buildPlan / applyPlan', () => {
  test('dry-run reports changes but writes nothing', () => {
    const root = notionExport();
    const before = snapshot(root);
    const { report, changes } = buildPlan(root);
    expect(report.isNotionExport).toBe(true);
    expect(changes.length).toBeGreaterThan(0);
    const after = snapshot(root);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [k, v] of before) expect(after.get(k)?.equals(v)).toBe(true);
  });

  test('apply performs all five transforms', () => {
    const root = notionExport();
    applyPlan(buildPlan(root));

    const home = read(root, `/Home ${HOME}.md`);
    expect(home).toContain(`[Content Plan](Content%20Plan%20${ID}.md)`);
    expect(home).toContain(`[Content Plan data](Content%20Plan%20${ID}.md)`);
    expect(home).toContain('> [!note]');
    expect(home).toContain('> Welcome!');
    expect(home).toMatch(/!\[]\(home-[a-z0-9-]+-inline-1\.png\)/);
    expect(home).not.toContain('data:image');

    const assets = walkFiles(root).filter((f) => f.endsWith('.png'));
    expect(assets).toHaveLength(1);

    const stub = read(root, `/Content Plan ${ID}.md`);
    expect(stub).toContain('| Headline | Status | Note |');
    expect(stub).toContain('line1<br>line2');
    expect(stub).toContain('a \\| b');
    expect(stub).toContain(`[Alpha (v1)](Content%20Plan/Alpha%20v1%20${R1}.md)`);
    expect(walkFiles(root).some((f) => f.endsWith(`Alpha v1 ${R1}.md`))).toBe(true);

    const alpha = read(root, `/Content Plan/Alpha v1 ${R1}.md`);
    expect(alpha.startsWith('---\n')).toBe(true);
    expect(alpha).toContain('Status: Done');
    expect(alpha).toContain('## Body');
  });

  test('preserves an inline image destination occupied after planning', () => {
    const page = `Page ${R1}.md`;
    const contents = `# Page\n\n![](data:image/png;base64,${PNG})\n`;
    const destination = `page-${R1}-inline-1.png`;
    const root = makeTree({ [page]: contents });

    const plan = buildPlan(root);
    expect(plan.report.assetsExtracted).toBe(1);
    const existing = 'Asset created after planning';
    populateTree(root, { [destination]: existing });

    expect(() => applyPlan(plan)).toThrow();
    expect(read(root, destination)).toBe(existing);
    expect(read(root, page)).toBe(contents);
  });

  test('is idempotent — a second apply changes nothing', () => {
    const root = notionExport();
    applyPlan(buildPlan(root));
    const afterFirst = snapshot(root);

    const secondPlan = buildPlan(root);
    expect(secondPlan.changes).toHaveLength(0);
    expect(secondPlan.assets).toHaveLength(0);
    applyPlan(secondPlan);

    const afterSecond = snapshot(root);
    expect([...afterSecond.keys()].sort()).toEqual([...afterFirst.keys()].sort());
    for (const [k, v] of afterFirst) expect(afterSecond.get(k)?.equals(v)).toBe(true);
  });

  test('refuses a non-Notion directory (no changes, flagged)', () => {
    const root = makeTree({ 'notes.md': '# Notes\n\nPlain.\n', 'more.md': '# More\n' });
    const { report, changes } = buildPlan(root);
    expect(report.isNotionExport).toBe(false);
    expect(changes).toHaveLength(0);
  });

  test('--force processes even when detection is negative', () => {
    const root = makeTree({ 'page.md': '# P\n\n[x](Foo Bar.md)\n' });
    const { changes } = buildPlan(root, { force: true });
    expect(changes.some((c) => c.content.includes('[x](<Foo Bar.md>)'))).toBe(true);
  });

  test('--only limits the transforms run', () => {
    const root = makeTree({
      [`Home ${HOME}.md`]: '# Home\n\n[x](Foo Bar.md)\n\n<aside>\nHi\n</aside>\n',
      [`Content Plan ${ID}_all.csv`]: 'Headline\nAlpha\n',
    });
    const { report } = buildPlan(root, { selected: new Set(['links']) });
    expect(report.transforms.links).toBeGreaterThan(0);
    expect(report.transforms.callouts).toBe(0);
    expect(report.transforms.tables).toBe(0);
  });

  test('creates a table page for a database CSV that has no stub (orphan)', () => {
    const root = makeTree({
      [`Home ${HOME}.md`]: '# Home\n',
      [`Customers ${ID}_all.csv`]: 'Name,Type\nAcme,Paid\n',
      [`Customers/Acme ${R1}.md`]: '# Acme\n\nType: Paid\n',
    });
    const { changes, report } = buildPlan(root);
    expect(report.stubsCreated).toBe(1);
    const stub = changes.find((c) => c.path.endsWith(`Customers ${ID}.md`));
    expect(stub).toBeDefined();
    expect(stub?.content.startsWith('# Customers')).toBe(true);
    expect(stub?.content).toContain('| Name | Type |');
    expect(stub?.content).toContain(`[Acme](Customers/Acme%20${R1}.md)`);
  });

  test('--remove-csv schedules the CSV for deletion', () => {
    const root = notionExport();
    const { deletions, report } = buildPlan(root, { removeCsv: true });
    expect(deletions.some((p) => p.endsWith('_all.csv'))).toBe(true);
    expect(report.csvsRemoved).toBeGreaterThan(0);
  });

  test('--remove-csv deletes the CSV, keeps the table + row pages, stays idempotent', () => {
    const root = notionExport();
    applyPlan(buildPlan(root, { removeCsv: true }));
    expect(walkFiles(root).some((f) => f.endsWith('_all.csv'))).toBe(false);
    expect(read(root, `/Content Plan ${ID}.md`)).toContain('| Headline | Status | Note |');
    expect(walkFiles(root).some((f) => f.endsWith(`Alpha v1 ${R1}.md`))).toBe(true);

    const second = buildPlan(root, { removeCsv: true });
    expect(second.changes).toHaveLength(0);
    expect(second.deletions).toHaveLength(0);
  });

  test('redirects a cross-page link to a database CSV onto the table page (no dangle after --remove-csv)', () => {
    const root = makeTree({
      [`Hub ${HOME}.md`]: `# Hub\n\nSee [Customers](Customers%20${ID}_all.csv).\n`,
      [`Customers ${ID}_all.csv`]: 'Name,Type\nAcme,Paid\n',
      [`Customers/Acme ${R1}.md`]: '# Acme\n\nType: Paid\n',
    });
    applyPlan(buildPlan(root, { removeCsv: true }));
    const hub = read(root, `/Hub ${HOME}.md`);
    expect(hub).toContain(`[Customers](Customers%20${ID}.md)`);
    expect(hub).not.toContain('_all.csv');
    expect(walkFiles(root).some((f) => f.endsWith(`Customers ${ID}.md`))).toBe(true);
  });

  test('reports wide tables and ambiguous title links', () => {
    const wideHeader = Array.from({ length: 20 }, (_, i) => `col${i}`).join(',');
    const root = makeTree({
      [`Home ${HOME}.md`]: '# Home\n',
      [`Big ${ID}_all.csv`]: `${wideHeader}\n`,
      [`Dupes ${R1}_all.csv`]: 'Title,X\nNotes,1\nNotes,2\n',
      [`Dupes/Notes ${R1}.md`]: '# Notes\n',
      [`Dupes/Notes ${R2}.md`]: '# Notes\n',
    });
    const { report } = buildPlan(root);
    expect(report.wideTables.length).toBeGreaterThan(0);
    expect(report.ambiguousTitleLinks).toBeGreaterThan(0);
  });
});

describe('Notion row matching', () => {
  test('links by heading within the database and fills only empty cells, even on reruns', () => {
    const root = makeTree({
      [`DB ${ID}_all.csv`]:
        'Title,Owner,Status\n"www.example.org/path/\nDetails",,CSV\nReview,,Ready\nReview,,Done\nLost,,\n,,\nRepeat,,\nRepeat,,\n',
      [`DB/Short ${R1}.md`]: '# http://example.org/path\n\nOwner: Jo | Lee\nStatus: Page\n',
      [`DB/A ${R2}.md`]: '---\nStatus: Done\nOwner: Bea\n---\n# Review\n',
      'DB/B.md': '# Review\n\nOwner: Ada\nStatus: Ready\n',
      'DB/Repeat.md': '# Repeat\n\nOwner: Unknown\n',
      'DB/Sub/Lost.md': '# Lost\n\nOwner: Other\n',
      'Other/Lost.md': '# Lost\n',
    });
    const plan = buildPlan(root);
    expect(plan.report).toMatchObject({
      rowsLinked: 3,
      cellsFilled: 3,
      ambiguousTitleLinks: 2,
      unmatchedRows: [
        { row: 5, reason: 'no-match', title: 'Lost' },
        { row: 6, reason: 'empty-title' },
        { row: 7, reason: 'ambiguous' },
        { row: 8, reason: 'ambiguous' },
      ],
    });
    applyPlan(plan);
    const table = read(root, `DB ${ID}.md`);
    expect(table).toContain(
      `[www.example.org/path/<br>Details](DB/Short%20${R1}.md) | Jo \\| Lee | CSV`,
    );
    expect(table).toContain('[Review](DB/B.md) | Ada | Ready');
    expect(table).toContain(`[Review](DB/A%20${R2}.md) | Bea | Done`);
    expect(table).not.toContain('Unknown');
    expect(read(root, 'DB/Sub/Lost.md')).toBe('# Lost\n\nOwner: Other\n');
    expect(buildPlan(root).changes).toEqual([]);
  });

  test('does not assign a page twice or guess from a conflicting or tied property', () => {
    const root = makeTree({
      'DB_all.csv': 'Title,Team,Level\nNote,A,1\nNote,A,1\nNote,A,\nNote,B,1\n',
      'DB/One.md': '# Note\n\nTeam: A\nLevel: 1\n',
      'DB/Two.md': '# Note\n\nTeam: A\nLevel: 2\n',
    });
    const plan = buildPlan(root);
    expect(plan.report.unmatchedRows).toHaveLength(4);
    expect(plan.changes.find((c) => c.path.endsWith('DB.md'))?.content).not.toContain('[Note]');
  });
});

describe('Notion export links', () => {
  test('repairs only unambiguous targets outside code and audits missing links', () => {
    const text = [
      '# Home',
      `[page](https://www.notion.so/work/Title-${R1}?pvs=4#block)`,
      `[other](https://example.com/?next=https://notion.so/${R1})`,
      `[wrong](https://notion.so.evil.test/${R1})`,
      `[missing](https://team.notion.site/${R2})`,
      `[ambiguous](https://app.notion.com/${ID})`,
      '![photo](assets/Pic%20(1).png?x=1#top "hello")',
      '[already](Assets/Pic%20%281%29.png)',
      '[broken](missing.md)',
      '`[code](missing.md)`',
      '~~~~',
      '[block](missing.md)',
      '~~~',
      '[still code](missing.md)',
      '~~~~',
      '    [indented](missing.md)',
      'Not Markdown ](Foo Bar.md)',
      '[broken](https://example.org/[nested](Foo Bar.md))',
    ];
    const root = makeTree({
      [`Home ${HOME}.md`]: text.join('\n'),
      'Assets/Pic (1).png': 'picture',
      [`P (1) ${R1}.md`]: '# Page',
      [`A ${ID}.md`]: '# A',
      [`B ${ID}.md`]: '# B',
    });
    const plan = buildPlan(root);
    expect(plan.report.unresolvedLinks).toMatchObject([
      { line: 5, reason: 'notion-missing' },
      { line: 6, reason: 'notion-ambiguous' },
      { line: 9, reason: 'missing' },
    ]);
    applyPlan(plan);
    text[1] = `[page](P%20%281%29%20${R1}.md#block)`;
    text[6] = '![photo](Assets/Pic%20%281%29.png?x=1#top "hello")';
    expect(read(root, `Home ${HOME}.md`)).toBe(text.join('\n'));
    expect(buildPlan(root).changes).toEqual([]);
  });
});

describe('Safe Notion path changes', () => {
  test('retains both IDs on case-folded collisions and never overwrites a new path', () => {
    const root = makeTree({
      [`One ${R1}.md`]: '# 1',
      [`one ${R2}.md`]: '# 2',
      [`Page ${HOME}.md`]: '# 3',
      [`notes ${ID}.md`]: '# 4',
      'Notes.md': '# 5',
    });
    const plan = buildPlan(root, { stripIds: true });
    expect(plan.report.collisions).toHaveLength(3);
    expect(plan.report.renames).toHaveLength(1);
    populateTree(root, { 'Page.md': 'unrelated' });
    const original = snapshot(root);
    expect(() => applyPlan(plan)).toThrow();
    expect(snapshot(root)).toEqual(original);
  });

  test('preserves unnamed attachments unless the signature and new name are unambiguous', () => {
    const png = Buffer.from(PNG, 'base64');
    const root = makeTree({
      [`Page ${ID}.md`]:
        '![one](attachments/one) [two](attachments/two) [three](attachments/three)',
      'attachments/one': png,
      'attachments/two': 'ambiguous',
      'attachments/three': png,
      'attachments/three.png': 'other',
    });
    const plan = buildPlan(root);
    expect(plan.report.unknownAttachments).toHaveLength(1);
    expect(plan.report.collisions).toHaveLength(1);
    applyPlan(plan);
    expect(read(root, `Page ${ID}.md`)).toBe(
      '![one](attachments/one.png) [two](attachments/two) [three](attachments/three)',
    );
    expect(readFileSync(join(root, 'attachments/one.png'))).toEqual(png);
    expect(read(root, 'attachments/three.png')).toBe('other');
  });

  test('keeps existing prose and CSV when a table would overwrite a page', () => {
    const root = makeTree({ 'Info_all.csv': 'Title\nOne\n', 'Info.md': '# Info\n\nMy notes' });
    const before = snapshot(root);
    const plan = buildPlan(root, { removeCsv: true });
    expect(plan.report.skippedTables).toHaveLength(1);
    applyPlan(plan);
    expect(snapshot(root)).toEqual(before);
  });
});

describe('Notion page cleanup', () => {
  test('splits at safe block boundaries by UTF-8 bytes and preserves fenced examples', () => {
    const block = '猫'.repeat(100_000);
    const code = '\n\n~~~\n\n# example\n\n~~~\n\n';
    const root = makeTree({
      [`Document ${ID}.md`]: `# Document\n\n${block}${code}${block}\n`,
      'Large.md': `~~~\n${block}\n\n${block}\n~~~`,
      'Collision.md': `${block}\n\n${block}`,
      'Collision - part 2.md': 'other',
    });
    const plan = buildPlan(root, { stripIds: true });
    expect(plan.report.unsplittable).toHaveLength(2);
    applyPlan(plan);
    const first = read(root, 'Document.md');
    const second = read(root, 'Document - part 2.md');
    expect(first).toContain('[Part 2](Document%20-%20part%202.md)');
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(512 * 1024);
    expect(Buffer.byteLength(second)).toBeLessThanOrEqual(512 * 1024);
    expect(`${first.slice(0, first.indexOf('[Part 2]')).trimEnd()}\n\n${second}`).toBe(
      `# Document\n\n${block}${code}${block}\n`,
    );
    expect(read(root, 'Collision - part 2.md')).toBe('other');
    expect(read(root, 'Large.md')).toBe(`~~~\n${block}\n\n${block}\n~~~`);
    expect(buildPlan(root, { force: true }).changes).toEqual([]);
  });

  test('removes only exported view settings and callout icons, preserving examples and other content', () => {
    const database = `DB%20${ID}.md`;
    const view = `[Untitled](${database})\nfilters:\n  - property: Status\n    value: Done\nsort:\n  - property: Date\n    direction: ascending`;
    const note =
      '> [!note]\n> <img src="/icons/bulb_gray.svg" alt="/icons/bulb_gray.svg" width="40px" />\n> Read me';
    const examples = `~~~md\n${view}\n${note}\n<aside>example</aside>\n~~~`;
    const root = makeTree({
      [`DB ${ID}_all.csv`]: 'Name\n',
      [`DB ${ID}.md`]: '# All tasks',
      'Home.md': `${view}\n\nfilters:\n  Keep this.\n\n${note}\n\n${examples}`,
    });
    applyPlan(buildPlan(root));
    expect(read(root, 'Home.md')).toBe(
      `[All tasks](${database})\n\nfilters:\n  Keep this.\n\n> [!note]\n> Read me\n\n${examples}`,
    );
  });
});

describe('Preserving export data', () => {
  test('does not discard extra CSV values, hand-edited tables, or an updated CSV', () => {
    const root = makeTree({
      'Extra_all.csv': 'Name\nOne,Two\n',
      'Changed_all.csv': 'Name\nOne\n',
      'Changed.md': '# Changed\n\n| Name |\n| --- |\n| My edits |\n',
      'Tasks_all.csv': 'Name\nTwo\n',
    });
    const plan = buildPlan(root, { removeCsv: true });
    expect(plan.deletions).toEqual([join(root, 'Tasks_all.csv')]);
    populateTree(root, { 'Tasks_all.csv': 'Name\nNew\n' });
    const before = snapshot(root);
    expect(() => applyPlan(plan)).toThrow();
    expect(snapshot(root)).toEqual(before);
  });
  test('keeps code examples, updates reference definitions, and avoids nested URL corruption', () => {
    const text = [
      '[Guide][page]',
      '',
      `[page]: Guide%20${ID}.md "Guide"`,
      '`<aside>code</aside>`',
      '~~~',
      `![](data:image/png;base64,${PNG})`,
      '~~~',
      `https://example.com/[bad](https://notion.so/${ID})`,
    ];
    const root = makeTree({ 'Home.md': text.join('\n'), [`Guide ${ID}.md`]: '# Guide' });
    applyPlan(buildPlan(root, { stripIds: true }));
    text[2] = '[page]: Guide.md "Guide"';
    expect(read(root, 'Home.md')).toBe(text.join('\n'));
  });
  test('does not claim a shared folder for two exports with the same database name', () => {
    const root = makeTree({
      [`DB ${ID}_all.csv`]: 'Title\nSame',
      [`DB ${HOME}_all.csv`]: 'Title\nSame',
      'DB/Same.md': '# Same',
    });
    expect(buildPlan(root).report.unmatchedRows).toMatchObject([
      { reason: 'ambiguous' },
      { reason: 'ambiguous' },
    ]);
  });
});

test('uses a distinguishing property when only one of two same-title rows has a page', () => {
  const root = makeTree({
    'DB_all.csv': 'Title,Status\nReview,Ready\nReview,Done\n',
    'DB/A.md': '# Review\n\nStatus: Done',
  });
  const plan = buildPlan(root);
  expect(plan.report.unmatchedRows).toMatchObject([{ row: 2, reason: 'ambiguous' }]);
  applyPlan(plan);
  expect(read(root, 'DB.md')).toContain('| [Review](DB/A.md) | Done |');
});

test('preserves a same-named folder created after preview and avoids a partial move', () => {
  const root = makeTree({ [`A ${R1}.md`]: '# A', [`B ${R2}.md`]: '# B' });
  const plan = buildPlan(root, { stripIds: true });
  populateTree(root, { 'B.md/Other.md': 'keep' });
  const before = snapshot(root);
  expect(() => applyPlan(plan)).toThrow();
  expect(snapshot(root)).toEqual(before);
});

test('treats a Markdown-looking title as label text and leaves unknown settings untouched', () => {
  const view = '[Tasks](DB.md)\nfilters:\n  - property: Status\n    custom: not an exported filter';
  const root = makeTree({
    'Home.md': view,
    'DB_all.csv': 'Title\n[site](https://example.com)\n',
    'DB/Link.md': '# [site](https://example.com)',
  });
  applyPlan(buildPlan(root));
  expect(read(root, 'DB.md')).toContain('[\\[site\\](https://example.com)](DB/Link.md)');
  expect(read(root, 'Home.md')).toBe(view);
});

describe('Notion lists and code', () => {
  test('repairs nested list links across moves without changing literal code', () => {
    const page = `Space/${HOME}/Home ${R1}.md`;
    const db = `../../Tasks%20${ID}_all.csv`;
    const image = '../../attachments/a.png';
    const code = `[literal](${db})`;
    const text = [
      '# Home',
      '',
      '- Parent',
      '    - Child',
      '',
      `        ![Picture](${image})`,
      '',
      `        - See [DB](${db})`,
      `            - [Home](Home%20${R1}.md)`,
      '',
      '        ~~~',
      `        ${code}`,
      '        ~~~',
      '',
      'End',
      '',
      `    ${code}`,
      '',
    ];
    const root = makeTree({
      [page]: text.join('\n'),
      [`Tasks ${ID}_all.csv`]: 'Name\n',
      'attachments/a.png': 'png',
    });
    const plan = buildPlan(root, { removeCsv: true, stripIds: true });
    expect(plan.report.unresolvedLinks).toEqual([]);
    applyPlan(plan);
    text[5] = '        ![Picture](../attachments/a.png)';
    text[7] = '        - See [DB](../Tasks.md)';
    text[8] = '            - [Home](Home.md)';
    expect(read(root, 'Space/Home.md')).toBe(text.join('\n'));
  });

  test('splits a large list between top-level items without splitting nested items', () => {
    const a = `- First\n    - ${'a'.repeat(300_000)}\n`;
    const b = `- Second\n    - ${'b'.repeat(300_000)}\n`;
    const root = makeTree({ [`Notes ${ID}.md`]: `# Notes\n\n${a}${b}` });
    const plan = buildPlan(root, { stripIds: true });
    expect(plan.report.unsplittable).toEqual([]);
    applyPlan(plan);
    expect(read(root, 'Notes.md')).toBe(`# Notes\n\n${a}\n\n[Part 2](Notes%20-%20part%202.md)\n`);
    expect(read(root, 'Notes - part 2.md')).toBe(b);
  });
});

describe('Notion view exports', () => {
  test('converts a CSV stub with Notion view text, including the last line without a newline', () => {
    const csv = `Tasks%20${ID}_all.csv`;
    const name = `Tasks ${ID}.md`;
    const root = makeTree({
      [`Tasks ${ID}_all.csv`]: 'Title,Status,Project team\nBug,Open,\n',
      [name]: `# Tasks\n\n[Tasks](${csv})\n\nfilters: \nStatus\nsort: \nUpdated: descending`,
      'Home.md': [
        `[Untitled](Tasks%20${ID}.md)`,
        '',
        'filters: ',
        'Project team',
        'Status',
        'sort: ',
        'Last edited: ascending',
        '',
        'Keep me.',
        '',
        `[Tasks](${csv})`,
        '',
        'sort: ',
        '~`xL: descending',
        '',
        '## Notes',
        '',
        `[Tasks](${csv})`,
        '',
        'filters:',
        'Free text',
        '',
      ].join('\n'),
    });
    const plan = buildPlan(root, { removeCsv: true, stripIds: true });
    expect(plan.report.skippedTables).toEqual([]);
    applyPlan(plan);
    expect(read(root, 'Tasks.md')).toContain('| Bug | Open |');
    expect(read(root, 'Tasks.md')).not.toContain('filters:');
    expect(read(root, 'Home.md')).toBe(
      '[Tasks](Tasks.md)\n\nKeep me.\n\n[Tasks](Tasks.md)\n\n## Notes\n\n[Tasks](Tasks.md)\n\nfilters:\nFree text\n',
    );
  });

  test('retains the prose and linked row pages of a database overview alongside its table', () => {
    const csv = `Books ${ID}_all.csv`;
    const page = `Books ${ID}.md`;
    const original = `# Books\n\nReading notes\n\n[First](Books/First%20${R1}.md)`;
    const root = makeTree({
      [csv]: 'Name,Owner\nFirst,\n',
      [page]: original.replace('Reading notes', '<aside>Reading notes</aside>'),
      [`Books/First ${R1}.md`]: '# First\n\nOwner: Jo',
    });
    applyPlan(buildPlan(root));
    expect(read(root, page)).toContain(
      `${original.replace('Reading notes', '> [!note]\n> Reading notes')}\n\n| Name | Owner |`,
    );
    expect(read(root, page)).toContain(`| [First](Books/First%20${R1}.md) | Jo |`);
    expect(buildPlan(root).changes).toEqual([]);
    const plan = buildPlan(root, { removeCsv: true });
    expect(plan.deletions).toEqual([join(root, csv)]);
    applyPlan(plan);
    expect(read(root, page)).toContain('Reading notes');
  });

  test('drops Notion app icons and their spacer, preserving other images', () => {
    const note = (host: string) =>
      `<aside>\n<img src="https://${host}/icons/notion_gray.svg" alt="icon" width="40px" />\n\nKeep me.\n</aside>`;
    const root = makeTree({
      [`Note ${ID}.md`]: `${note('app.notion.com')}\n${note('other.test')}`,
    });
    applyPlan(buildPlan(root));
    expect(read(root, `Note ${ID}.md`)).toBe(
      '> [!note]\n> Keep me.\n> [!note]\n> <img src="https://other.test/icons/notion_gray.svg" alt="icon" width="40px" />\n>\n> Keep me.',
    );
  });
});

describe('Notion database title variants', () => {
  test('keeps repeated untitled databases scoped to their exported row folders', () => {
    const root = makeTree({
      [`Untitled Database ${R1}_all.csv`]: 'Title\nOne\nThree',
      [`Untitled Database ${R2}_all.csv`]: 'Title\nTwo',
      'Untitled/One.md': '# One',
      'Untitled/Three.md': '# Three',
      'Untitled 2222-2222/Two.md': '# Two',
      'Untitled 2222-2222/Extra.md': '# One',
    });
    const plan = buildPlan(root);
    expect(plan.report.rowsLinked).toBe(3);
    applyPlan(plan);
    expect(read(root, `Untitled Database ${R1}.md`)).toContain('[One](Untitled/One.md)');
    expect(read(root, `Untitled Database ${R2}.md`)).toContain(
      '[Two](Untitled%202222-2222/Two.md)',
    );
  });

  test('matches embedded URLs and corroborates duplicate headings with first-line properties', () => {
    const root = makeTree({
      [`Board ${R1}_View ${ID}_all.csv`]:
        'Title,Description,Owner\nVisit (https://example.org/),,\nReview,"Part one\nmore",\nReview,"Part two\nmore",',
      'Board/Web.md': '# Visit (example.org)',
      'Board/A.md': '# Review\n\nDescription: Part two\nOwner: Jo',
      'Board/B.md': '# Review\n\nDescription: Part one\nOwner: Lee',
    });
    const plan = buildPlan(root);
    expect(plan.report.rowsLinked).toBe(3);
    applyPlan(plan);
    const table = read(root, `Board ${R1}_View ${ID}.md`);
    expect(table).toContain('[Review](Board/B.md) | Part one<br>more | Lee');
    expect(table).toContain('[Review](Board/A.md) | Part two<br>more | Jo');
  });
});

test('preserves nested callout indentation so subsequent tasks remain links', () => {
  const root = makeTree({
    [`Notes ${ID}.md`]: [
      '- Parent',
      '',
      '    <aside>',
      '    💡 Tip',
      '',
      '    - Item',
      '        - Child',
      '    </aside>',
      '',
      `    - [ ] [Task](Notes%20${ID}.md)`,
    ].join('\n'),
  });
  applyPlan(buildPlan(root, { stripIds: true }));
  expect(read(root, 'Notes.md')).toBe(
    [
      '- Parent',
      '',
      '    > [!note]',
      '    > Tip',
      '    >',
      '    > - Item',
      '    >     - Child',
      '',
      '    - [ ] [Task](Notes.md)',
    ].join('\n'),
  );
});

test('keeps slashes in non-URL headings when comparing row titles', () => {
  const root = makeTree({
    'Tasks_all.csv': 'Title\nRead/ Write',
    'Tasks/Other.md': '# Read Write',
  });
  expect(buildPlan(root).report.rowsLinked).toBe(0);
});

test('can remove a retained CSV after stripping IDs from an untitled database', () => {
  const root = makeTree({
    [`Untitled Database ${ID}_all.csv`]: 'Title\nOne\nTwo',
    'Untitled/Two.md': '# Two',
    [`Untitled/One ${R1}.md`]: '# One',
  });
  applyPlan(buildPlan(root, { stripIds: true }));
  const cleanup = buildPlan(root, { removeCsv: true });
  expect(cleanup.report.rowsLinked).toBe(2);
  expect(cleanup.deletions).toEqual([join(root, 'Untitled Database_all.csv')]);
  expect(cleanup.changes).toEqual([]);
});

describe('independent export layouts', () => {
  test('links the column supported by page headings even when a status is also a title', () => {
    const root = makeTree({
      'Work_all.csv': 'Status,担当者,件名\nBacklog,,Orchid\nDone,,Backlog',
      'Work/Orchid.md': '# Orchid\n\nStatus: Backlog\n担当者: Val',
      'Work/Backlog.md': '# Backlog\n\nStatus: Done\n担当者: Pat',
    });
    applyPlan(buildPlan(root));
    expect(read(root, 'Work.md')).toContain(
      '| Backlog | Val | [Orchid](Work/Orchid.md) |\n| Done | Pat | [Backlog](Work/Backlog.md) |',
    );
  });

  test('does not choose between columns with equally strong evidence', () => {
    const root = makeTree({
      'Work_all.csv': 'From,To,Team\nOne,Two,\nTwo,One,',
      'Work/One.md': '# One\n\nTeam: A',
      'Work/Two.md': '# Two\n\nTeam: B',
    });
    const plan = buildPlan(root);
    expect(plan.report).toMatchObject({
      rowsLinked: 0,
      cellsFilled: 0,
      unmatchedRows: [{ reason: 'ambiguous' }, { reason: 'ambiguous' }],
    });
    applyPlan(plan);
    expect(read(root, 'Work.md')).toContain('| One | Two |  |');
  });

  test('leaves a similarly named folder untouched when a single heading coincides', () => {
    const root = makeTree({
      [`Untitled Database ${ID}_all.csv`]: 'Name,Owner\nIndex,',
      'Untitled/Index.md': '# Index\n\nOwner: Another team',
    });
    const plan = buildPlan(root);
    applyPlan(plan);
    expect(read(root, 'Untitled/Index.md')).toBe('# Index\n\nOwner: Another team');
    expect(plan.report).toMatchObject({ rowsLinked: 0, cellsFilled: 0 });
  });

  test('rewrites only destinations across code, multi-line labels and definitions', () => {
    const root = makeTree({
      [`Work ${ID}_all.csv`]: 'Name\nOne',
      [`Note ${HOME}.md`]: '# Note',
      'Home.md': [
        `[Open \`todo\`](Work%20${ID}_all.csv "Tasks")`,
        `[Open\nnote](Note%20${HOME}.md#intro)`,
        '[Tasks][ref]',
        '',
        `[ref]:\n  <Work%20${ID}_all.csv>`,
      ].join('\n'),
    });
    applyPlan(buildPlan(root, { removeCsv: true, stripIds: true }));
    expect(read(root, 'Home.md')).toBe(
      '[Open `todo`](Work.md "Tasks")\n[Open\nnote](Note.md#intro)\n[Tasks][ref]\n\n[ref]:\n  <Work.md>',
    );
  });

  test('preserves prose after a database link even if it resembles a list of filters', () => {
    const root = makeTree({
      'Work_all.csv': 'Name,State\nOne,Open',
      'Home.md': '[Work](Work_all.csv)\n\nfilters: \nPlease keep these notes\n\nMore text',
    });
    applyPlan(buildPlan(root));
    expect(read(root, 'Home.md')).toBe(
      '[Work](Work.md)\n\nfilters: \nPlease keep these notes\n\nMore text',
    );
  });

  test('keeps an edited overview with a table without outer pipes', () => {
    const page = `Work ${ID}.md`;
    const root = makeTree({
      [`Work ${ID}_all.csv`]: 'Name,Owner\nTop,',
      'Work/Top.md': '# Top',
      [page]: '# Work\n\n[Top](Work/Top.md)\n\nName | Owner\n--- | ---\nTop | Hand edited',
    });
    const before = snapshot(root);
    const plan = buildPlan(root, { removeCsv: true });
    expect(plan.report.skippedTables).toEqual([join(root, page)]);
    applyPlan(plan);
    expect(snapshot(root)).toEqual(before);
  });
});

test('never infers a title from a known property when the matching page is absent', () => {
  const root = makeTree({
    'Work_all.csv': 'Status,Task,Owner\nBacklog,New project,\nDone,,',
    'Work/Backlog.md': '# Backlog\n\nStatus: Done\nOwner: Pat',
  });
  const plan = buildPlan(root);
  expect(plan.report).toMatchObject({ rowsLinked: 0, cellsFilled: 0 });
  applyPlan(plan);
  expect(read(root, 'Work.md')).toContain('| Backlog | New project |  |');
});

test('an inline mention in prose does not authorize appending a table and deleting its CSV', () => {
  const root = makeTree({
    [`Work ${ID}_all.csv`]: 'Task\nOne',
    [`Work ${ID}.md`]: '# Work\n\nSee [One](Work/One.md) for details.',
    'Work/One.md': '# One',
  });
  const before = snapshot(root);
  applyPlan(buildPlan(root, { removeCsv: true }));
  expect(snapshot(root)).toEqual(before);
});

test('does not lift properties from unrelated pages in a shortened folder', () => {
  const root = makeTree({
    [`Projet spécial ${ID}_all.csv`]: 'Titre,Owner\nUn,\nDeux,',
    'Projet/Un.md': '# Un\n\nOwner: Pat',
    'Projet/Deux.md': '# Deux\n\nOwner: Tom',
    'Projet/Notes.md': '# Notes\n\nOwner: Other',
  });
  const plan = buildPlan(root);
  applyPlan(plan);
  expect(read(root, 'Projet/Notes.md')).toBe('# Notes\n\nOwner: Other');
  expect(plan.report.rowsLinked).toBe(2);
});

test('keeps link examples inside inline HTML code and Markdown code spans', () => {
  const example = `[Docs](Docs%20${ID}.md)`;
  const text = `Try <code>${example}</code> or \`${example}\` and then ${example}`;
  const root = makeTree({ 'Home.md': text, [`Docs ${ID}.md`]: '# Docs' });
  applyPlan(buildPlan(root, { stripIds: true }));
  expect(read(root, 'Home.md')).toBe(
    `Try <code>${example}</code> or \`${example}\` and then [Docs](Docs.md)`,
  );
});

test('leaves pages with incoming and local fragments intact regardless of walk order', () => {
  const block = 'a'.repeat(270000);
  const root = makeTree({
    'A.md': `${block}\n\n${block}\n\n# Details`,
    'Local.md': `# Top\n\n${block}\n\n${block}\n\n[Back](#top)`,
    [`Z ${ID}.md`]: '[details](A.md#details)',
  });
  const plan = buildPlan(root);
  expect(plan.report.unsplittable.sort()).toEqual([join(root, 'A.md'), join(root, 'Local.md')]);
  expect(plan.report.splitParts).toEqual([]);
  expect(plan.changes).toEqual([]);
  const splitOnly = buildPlan(root, { selected: new Set(['split']) });
  expect(splitOnly.report.unsplittable.sort()).toEqual(plan.report.unsplittable);
  expect(splitOnly.changes).toEqual([]);
});

test('reserves empty and planned directories before moving or splitting files', () => {
  const block = 'x'.repeat(270000);
  const root = makeTree({
    [`Note ${ID}.md`]: '# Note',
    'Long.md': `${block}\n\n${block}`,
    [`Long - part 2.md ${R1}/File.md`]: '# File',
    [`CON ${R2}.md`]: '# Console',
    [`CON ${R2}_all.csv`]: 'Name\nOne\n',
  });
  mkdirSync(join(root, 'Note.md'));
  const plan = buildPlan(root, { stripIds: true });
  expect(plan.report.collisions).toContain(join(root, `Note ${ID}.md`));
  expect(plan.report.unsplittable).toEqual([join(root, 'Long.md')]);
  applyPlan(plan);
  expect(read(root, `CON ${R2}.md`)).toContain('# Console');
  expect(read(root, `CON ${R2}_all.csv`)).toBe('Name\nOne\n');
  expect(read(root, 'Long - part 2.md/File.md')).toBe('# File');
});

test('keeps the database association for a shortened row folder until CSV removal', () => {
  const csv = `Untitled Database ${R2}_all.csv`;
  const root = makeTree({ [csv]: 'Name\nTwo\n', 'Untitled 2222-2222/Two.md': '# Two' });
  applyPlan(buildPlan(root, { stripIds: true }));
  const cleanup = buildPlan(root, { removeCsv: true });
  expect(cleanup.report.rowsLinked).toBe(1);
  expect(cleanup.deletions).toEqual([join(root, csv)]);
  expect(cleanup.changes).toEqual([]);
});

test('a failed copy leaves no duplicate files or folders to block the retry', () => {
  const root = makeTree({
    [`Files ${ID}/one.txt`]: 'one',
    [`Files ${ID}/two.txt`]: 'two',
    [`Home ${R1}.md`]: '# Home',
  });
  const plan = buildPlan(root, { stripIds: true });
  const copies = plan.report.renames.filter((move) => move.from.endsWith('.txt'));
  const later = copies[1].from;
  const data = readFileSync(later);
  unlinkSync(later);
  const before = snapshot(root);
  expect(() => applyPlan(plan)).toThrow();
  expect(snapshot(root)).toEqual(before);
  writeFileSync(later, data);
  const retry = buildPlan(root, { stripIds: true });
  expect(retry.report.collisions).toEqual([]);
  applyPlan(retry);
  expect(read(root, 'Files/one.txt')).toBe('one');
  expect(read(root, 'Files/two.txt')).toBe('two');
});

test('keeps empty folders when there are no files to move', () => {
  const root = makeTree({ 'Home.md': '# Home' });
  const empty = join(root, `Notes ${ID}`);
  mkdirSync(empty);
  const plan = buildPlan(root, { stripIds: true, force: true });
  expect(plan.report.filesChanged).toBe(0);
  applyPlan(plan);
  expect(readdirSync(empty)).toEqual([]);
});

test('protects headings referenced by extensionless paths', () => {
  const block = 'x'.repeat(270000);
  const root = makeTree({
    [`Home ${ID}.md`]: '[details](Guide#details)',
    'Guide.md': `${block}\n\n# Details\n\n${block}`,
  });
  const { report } = buildPlan(root);
  expect(report.unresolvedLinks).toEqual([]);
  expect(report.unsplittable).toEqual([join(root, 'Guide.md')]);
});

test('releases the short-ID database name when deleting its CSV in the same run', () => {
  const root = makeTree({
    [`Tasks ${R2}_all.csv`]: 'Name\nOne\n',
    'Tasks 2222-2222/One.md': '# One',
  });
  applyPlan(buildPlan(root, { stripIds: true, removeCsv: true }));
  expect(read(root, 'Tasks.md')).toContain('[One](Tasks%202222-2222/One.md)');
});
