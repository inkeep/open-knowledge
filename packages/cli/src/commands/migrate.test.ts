import { Buffer } from 'node:buffer';
import {
  chmodSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { assetCollisionCandidates } from '@inkeep/openknowledge-core/asset-naming';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterAll, afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { makeTree as populateTree, read } from './migrate/notion/mktree.test-helper.ts';
import { migrateCommand } from './migrate.ts';

const makeTempDir = createTempDirFactory(afterAll);

function makeTree(files: Parameters<typeof populateTree>[1]): string {
  return populateTree(makeTempDir('ok-migrate-'), files);
}

const ID = '0123456789abcdef0123456789abcdef';
const R1 = '11111111111111111111111111111111';
const R2 = '22222222222222222222222222222222';

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  process.exitCode = 0;
  const originalLog = console.log;
  const originalErr = console.error;
  let stdout = '';
  let stderr = '';
  console.log = (msg?: unknown) => {
    stdout += `${String(msg)}\n`;
  };
  console.error = (msg?: unknown) => {
    stderr += `${String(msg)}\n`;
  };
  try {
    await migrateCommand().parseAsync(['notion', ...args], { from: 'user' });
  } finally {
    console.log = originalLog;
    console.error = originalErr;
  }
  const code = process.exitCode ?? 0;
  process.exitCode = 0;
  return { code, stdout, stderr };
}

afterEach(() => {
  process.exitCode = 0;
});

describe('open-knowledge migrate notion inline images', () => {
  const redPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const bluePng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC';
  const page = `Page ${R1}.md`;
  const stem = `page-${R1}-inline-1`;
  const preferred = `${stem}.png`;

  function withInlinePhoto(png: string): string {
    return `# Page\n\n![photo](data:image/png;base64,${png})\n`;
  }

  test('preserves occupied filenames and extracts to the next free name', async () => {
    const existing = Buffer.from(bluePng, 'base64');
    const alternate = `${stem}-1.png`;
    const newName = `${stem}-2.png`;
    const oldLink = `![existing photo](${preferred})`;
    const root = makeTree({
      [page]: `${withInlinePhoto(redPng)}\n${oldLink}\n`,
      [preferred]: existing,
      [alternate]: existing,
    });

    expect((await run([root, '--apply'])).code).toBe(0);

    expect(readFileSync(join(root, preferred))).toEqual(existing);
    expect(readFileSync(join(root, alternate))).toEqual(existing);
    expect(read(root, page)).toContain(oldLink);
    expect(read(root, page)).toContain(`![photo](${newName})`);
    expect(readFileSync(join(root, newName))).toEqual(Buffer.from(redPng, 'base64'));
  });

  test('links each page to its own inline image when page names collide', async () => {
    const pages = { '東京.md': redPng, '京都.md': bluePng };
    const root = makeTree(
      Object.fromEntries(Object.entries(pages).map(([name, png]) => [name, withInlinePhoto(png)])),
    );

    expect((await run([root, '--apply'])).code).toBe(0);

    const targets = Object.entries(pages).map(([name, png]) => {
      const target = /^!\[photo\]\(([^)]+)\)$/m.exec(read(root, name))?.[1];
      assert.isString(target);
      expect(readFileSync(join(root, target))).toEqual(Buffer.from(png, 'base64'));
      return target;
    });
    expect(targets.sort()).toEqual(['inline-inline-1-1.png', 'inline-inline-1.png']);
  });

  test('extracts and links an inline image at its original free name', async () => {
    const root = makeTree({ [page]: withInlinePhoto(redPng) });

    expect((await run([root, '--apply'])).code).toBe(0);

    expect(read(root, page)).toContain(`![photo](${preferred})`);
    expect(readFileSync(join(root, preferred))).toEqual(Buffer.from(redPng, 'base64'));
  });

  test('preserves the export when two paths to a page need different image links', async () => {
    const otherPage = `Another page ${R2}.md`;
    const original = withInlinePhoto(redPng);
    const otherContent = withInlinePhoto(bluePng);
    const existing = Buffer.from(bluePng, 'base64');
    const alias = join('nested', page);
    const target = join('..', page);
    const root = makeTree({
      [otherPage]: otherContent,
      [page]: original,
      [join('nested', preferred)]: existing,
    });
    symlinkSync(target, join(root, alias), 'file');

    const { code, stderr } = await run([root, '--apply']);

    expect(code).toBe(4);
    expect(stderr).toContain(join(root, page));
    expect(stderr).toContain(join(root, alias));
    expect(stderr).toMatch(/move.*extra link.*run again/i);
    expect(readdirSync(root).sort()).toEqual([otherPage, 'nested', page].sort());
    expect(readdirSync(join(root, 'nested')).sort()).toEqual([page, preferred].sort());
    expect(read(root, page)).toBe(original);
    expect(read(root, otherPage)).toBe(otherContent);
    expect(readlinkSync(join(root, alias))).toBe(target);
    expect(readFileSync(join(root, 'nested', preferred))).toEqual(existing);
  });

  test('imports a page and its alias in the same folder with links that resolve from both', async () => {
    const alias = 'Shortcut.md';
    const existing = Buffer.from(bluePng, 'base64');
    const root = makeTree({ [page]: withInlinePhoto(redPng), [preferred]: existing });
    symlinkSync(page, join(root, alias), 'file');

    expect((await run([root, '--apply'])).code).toBe(0);

    expect(readlinkSync(join(root, alias))).toBe(page);
    expect(readFileSync(join(root, preferred))).toEqual(existing);
    for (const path of [page, alias]) {
      const target = /^!\[photo\]\(([^)]+)\)$/m.exec(read(root, path))?.[1];
      assert.isString(target, path);
      expect(target, path).not.toBe(preferred);
      expect(readFileSync(join(root, target)), path).toEqual(Buffer.from(redPng, 'base64'));
    }
  });

  test('preserves the export when every inline image filename is taken', async () => {
    const contents = {
      ...Object.fromEntries(
        assetCollisionCandidates(preferred).map((name, index) => [name, `Existing asset ${index}`]),
      ),
      [`Another page ${R2}.md`]: withInlinePhoto(bluePng),
      [page]: withInlinePhoto(redPng),
    };
    const root = makeTree(contents);

    const { code, stderr } = await run([root, '--apply']);

    expect(readdirSync(root).sort()).toEqual(Object.keys(contents).sort());
    for (const [name, expected] of Object.entries(contents)) {
      expect(read(root, name), name).toBe(expected);
    }
    expect(code).toBe(4);
    expect(stderr).toContain(preferred);
    expect(stderr).toMatch(/free a name.*(?:run again|rerun)/i);
  });
});

describe('open-knowledge migrate notion — exit codes', () => {
  test('exit 2 for an unknown --only transform', async () => {
    const root = makeTree({ 'page.md': '# P\n' });
    expect((await run([root, '--only', 'bogus'])).code).toBe(2);
  });

  test('exit 2 for a directory that is not a Notion export', async () => {
    const root = makeTree({ 'notes.md': '# Notes\n\nPlain.\n' });
    expect((await run([root])).code).toBe(2);
  });

  test('exit 2 with a machine-readable refusal on --json', async () => {
    const root = makeTree({ 'notes.md': '# Notes\n' });
    const { code, stdout } = await run([root, '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ refused: true, reason: 'not-a-notion-export' });
  });

  test('exit 0 and says so when there is nothing to change', async () => {
    const root = makeTree({ [`Clean ${ID}.md`]: '# Clean\n\nNo links here.\n' });
    const { code, stdout } = await run([root]);
    expect(code).toBe(0);
    expect(stdout).toContain('Nothing to change.');
  });

  test('exit 3 while a repeat apply still has unresolved rows', async () => {
    const root = makeTree({
      [`DB ${ID}_all.csv`]: 'Title,X\nNotes,1\nNotes,2\n',
      [`DB/Notes ${R1}.md`]: '# Notes\n',
      [`DB/Notes ${R2}.md`]: '# Notes\n',
    });
    expect((await run([root, '--apply'])).code).toBe(3);
    const retry = await run([root, '--apply', '--json']);
    expect(retry.code).toBe(3);
    expect(JSON.parse(retry.stdout)).toMatchObject({ filesChanged: 0, ambiguousTitleLinks: 2 });
  });

  test('exit 0 for a dry-run that has changes to preview', async () => {
    const root = makeTree({
      [`Home ${ID}.md`]: '# Home\n\n[x](Foo Bar.md)\n',
      'Foo Bar.md': '# Target',
    });
    expect((await run([root])).code).toBe(0);
  });

  test('exit 3 when --apply completes with ambiguous title links', async () => {
    const root = makeTree({
      [`DB ${ID}_all.csv`]: 'Title,X\nNotes,1\nNotes,2\n',
      [`DB/Notes ${R1}.md`]: '# Notes\n',
      [`DB/Notes ${R2}.md`]: '# Notes\n',
    });
    expect((await run([root, '--apply'])).code).toBe(3);
  });

  test('exit 3 when --apply produces a wide table (>15 columns)', async () => {
    const header = Array.from({ length: 16 }, (_, i) => `C${i}`).join(',');
    const row = Array.from({ length: 16 }, (_, i) => `v${i}`).join(',');
    const root = makeTree({ [`DB ${ID}_all.csv`]: `${header}\n${row}\n` });
    expect((await run([root, '--apply'])).code).toBe(3);
  });

  test('exit 4 naming the folder when it does not exist', async () => {
    const root = join(makeTempDir('ok-migrate-'), 'missing');
    for (const args of [[root], [root, '--force', '--apply']]) {
      const { code, stdout, stderr } = await run(args);
      expect(code).toBe(4);
      expect(stderr).toContain(`Can't read ${root}`);
      expect(stderr).not.toContain('--force');
      expect(stdout).toBe('');
    }
  });

  test('--json reports a folder it cannot read as a refusal', async () => {
    const root = join(makeTempDir('ok-migrate-'), 'missing');
    const { code, stdout, stderr } = await run([root, '--json']);
    expect(code).toBe(4);
    expect(JSON.parse(stdout)).toMatchObject({
      refused: true,
      reason: 'unreadable',
      paths: [root],
    });
    expect(stderr).toContain(`Can't read ${root}`);
  });

  test('--remove-csv deletes the CSV files once every page was read', async () => {
    const csv = `DB ${ID}_all.csv`;
    const root = makeTree({ [csv]: 'Title,X\nNotes,1\n', [`DB/Notes ${R1}.md`]: '# Notes\n' });
    await run([root, '--apply', '--remove-csv']);
    expect(readdirSync(root)).not.toContain(csv);
  });
});

function hostBlocksLockedFiles(): boolean {
  if (process.platform === 'win32') return false;
  const probe = join(makeTempDir('ok-migrate-probe-'), 'probe.md');
  writeFileSync(probe, 'x');
  chmodSync(probe, 0o000);
  try {
    readFileSync(probe);
    return false;
  } catch {
    return true;
  } finally {
    chmodSync(probe, 0o644);
  }
}

describe.skipIf(!hostBlocksLockedFiles())(
  'open-knowledge migrate notion — files it cannot read',
  () => {
    function restrict(path: string, mode: number, restored: number): void {
      chmodSync(path, mode);
      onTestFinished(() => chmodSync(path, restored));
    }

    test('refuses the whole move before copying from a locked directory', async () => {
      const root = makeTree({
        [`${ID}/Note ${R1}.md`]: '# Note',
        'Home.md': `[note](${ID}/Note%20${R1}.md)`,
      });
      restrict(join(root, ID), 0o555, 0o755);
      const applied = await run([root, '--apply', '--strip-ids', '--json']);
      expect(applied.code).toBe(4);
      expect(readdirSync(root)).not.toContain('Note.md');
      expect(read(root, 'Home.md')).toContain(ID);
      expect(JSON.parse(applied.stdout)).toMatchObject({ applied: false });
    });

    test('a preview names the page it could not read, exits 3, and offers nothing to apply', async () => {
      const root = makeTree({
        [`Home ${ID}.md`]: '# Home\n',
        [`Locked ${R1}.md`]: '# Locked\n\n[x](Foo Bar.md)\n',
      });
      restrict(join(root, `Locked ${R1}.md`), 0o000, 0o644);
      const { code, stdout } = await run([root]);
      expect(code).toBe(3);
      expect(stdout).toContain(`Locked ${R1}.md`);
      expect(stdout).not.toContain('Re-run with --apply');
      expect(stdout).not.toContain('Nothing to change.');
    });

    test('exit 3 when a folder lists its pages but they cannot be opened', async () => {
      const root = makeTree({ [`Home ${ID}.md`]: '# Home\n', [`Team/Page ${R1}.md`]: '# Page\n' });
      restrict(join(root, 'Team'), 0o444, 0o755);
      const { code, stdout } = await run([root, '--apply']);
      expect(code).toBe(3);
      expect(stdout).toContain(join('Team', `Page ${R1}.md`));
    });

    test('exit 4 listing the folder when the only export pages sit in a folder it cannot open', async () => {
      const root = makeTree({ 'notes.md': '# Notes\n', [`Team/Page ${R1}.md`]: '# Page\n' });
      restrict(join(root, 'Team'), 0o000, 0o755);
      const { code, stderr } = await run([root, '--apply']);
      expect(code).toBe(4);
      expect(stderr).toContain(join(root, 'Team'));
      expect(stderr).not.toContain('--force');
    });

    test('exit 4 naming a plain-named page whose contents could hold the only export marker', async () => {
      const root = makeTree({ 'notes.md': '# Notes\n', 'locked.md': '# Locked\n' });
      restrict(join(root, 'locked.md'), 0o000, 0o644);
      const { code, stdout } = await run([root, '--json']);
      expect(code).toBe(4);
      expect(JSON.parse(stdout)).toMatchObject({
        refused: true,
        reason: 'unreadable',
        paths: [join(root, 'locked.md')],
      });
    });

    test('--force counts a page it could not read once', async () => {
      const root = makeTree({ 'notes.md': '# Notes\n', 'locked.md': '# Locked\n' });
      restrict(join(root, 'locked.md'), 0o000, 0o644);
      const { code, stdout } = await run([root, '--force', '--json']);
      expect(code).toBe(3);
      expect(JSON.parse(stdout).unreadable).toEqual([join(root, 'locked.md')]);
    });

    test('--remove-csv keeps every CSV when a later table page cannot be read', async () => {
      const files: Record<string, string> = {};
      for (const name of ['Alpha', 'Beta', 'Gamma']) {
        files[`${name} ${ID}_all.csv`] = 'Title,X\nNotes,1\n';
        files[`${name} ${ID}.md`] = `# ${name}\n`;
      }
      const root = makeTree(files);
      restrict(join(root, `Beta ${ID}.md`), 0o000, 0o644);
      const preview = await run([root, '--remove-csv', '--json']);
      expect(JSON.parse(preview.stdout)).toMatchObject({ csvsRemoved: 0 });
      expect((await run([root, '--apply', '--remove-csv'])).code).toBe(3);
      for (const name of ['Alpha', 'Beta', 'Gamma']) {
        expect(readdirSync(root)).toContain(`${name} ${ID}_all.csv`);
      }
    });

    test('defers splitting while an unreadable page could link to a heading', async () => {
      const name = `Notes ${ID}.md`;
      const block = 'x'.repeat(270000);
      const root = makeTree({
        [name]: `${block}\n\n${block}\n\n# Details`,
        'Home.md': `[Details](Notes%20${ID}.md#details)`,
      });
      restrict(join(root, 'Home.md'), 0o000, 0o644);
      const preview = await run([root, '--json']);
      expect(JSON.parse(preview.stdout)).toMatchObject({
        unsplittable: [join(root, name)],
        splitParts: [],
      });
    });

    test('defers a database when its whole row folder is unreadable', async () => {
      const name = `DB ${ID}`;
      const root = makeTree({
        [`${name}_all.csv`]: 'Title,X\nNotes,\n',
        [`${name}/Notes.md`]: '# Notes\n\nX: 1\n',
      });
      restrict(join(root, name), 0o000, 0o755);
      expect((await run([root, '--apply'])).code).toBe(3);
      expect(readdirSync(root)).not.toContain(`${name}.md`);
      chmodSync(join(root, name), 0o755);
      expect((await run([root, '--apply'])).code).toBe(0);
      expect(read(root, `${name}.md`)).toContain('Notes.md) | 1 |');
    });

    test('--remove-csv keeps a CSV while one of its rows cannot be read, then removes it on the next run', async () => {
      const csv = `DB ${ID}_all.csv`;
      const table = `DB ${ID}.md`;
      const row = `DB/Notes ${R1}.md`;
      const root = makeTree({
        [csv]: 'Title,X\nNotes,\nOther,2\n',
        [row]: '# Notes\n\nX: 1\n',
        [`DB/Other ${R2}.md`]: '# Other\n\nX: 2\n',
      });
      chmodSync(join(root, row), 0o000);
      onTestFinished(() => chmodSync(join(root, row), 0o644));

      expect((await run([root, '--apply', '--remove-csv'])).code).toBe(3);
      expect(readdirSync(root)).toContain(csv);
      expect(readdirSync(root)).not.toContain(table);

      chmodSync(join(root, row), 0o644);
      expect((await run([root, '--apply', '--remove-csv'])).code).toBe(0);
      expect(readdirSync(root)).not.toContain(csv);
      expect(read(root, table)).toContain(`](${encodeURI(row)}) | 1 |`);
      expect(read(root, row)).toMatch(/^---\n/);
    });
  },
);

describe('Notion path cleanup', () => {
  test('previews and applies one map for moved sources, rows, tables and attachments', async () => {
    const home = `General/${ID}/Home ${R1}.md`;
    const root = makeTree({
      [home]: `[DB](DB%20${R2}_all.csv) [out](../../Outside.md) [photo](attachments/file%20${R1}.jpg)`,
      [`General/${ID}/DB ${R2}_all.csv`]: 'Name\nEntry\n',
      [`General/${ID}/DB/Entry ${R1}.md`]: '# Entry',
      [`General/${ID}/attachments/file ${R1}.jpg`]: 'raw',
      'Outside.md': `[home](General/${ID}/Home%20${R1}.md#section)`,
    });
    const args = [root, '--strip-ids', '--json'];
    const preview = await run(args);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout).renames.length).toBeGreaterThan(0);
    expect(read(root, home)).toContain('_all.csv');
    const applied = await run([...args, '--apply']);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout)).toEqual({ ...JSON.parse(preview.stdout), applied: true });
    expect(read(root, 'General/Home.md')).toBe(
      `[DB](DB.md) [out](../Outside.md) [photo](attachments/file%20${R1}.jpg)`,
    );
    expect(read(root, 'Outside.md')).toBe('[home](General/Home.md#section)');
    expect(read(root, 'General/DB.md')).toContain('[Entry](DB/Entry.md)');
    expect(read(root, 'General/DB/Entry.md')).toBe('# Entry');
    expect(read(root, `General/attachments/file ${R1}.jpg`)).toBe('raw');
    expect(readdirSync(join(root, 'General'))).not.toContain(ID);
    expect(JSON.parse((await run(args)).stdout)).toMatchObject({ filesChanged: 0, renames: [] });
  });
});

describe('Notion migration safety and reports', () => {
  test('lists row and link exceptions in preview and JSON with a review exit on apply', async () => {
    const root = makeTree({
      'Tasks_all.csv': 'Name\nNot here\n',
      'Home.md': '[bad](bad.md)',
    });
    const preview = await run([root]);
    expect(preview.code).toBe(3);
    expect(preview.stdout).toContain('Tasks_all.csv row 2 (no-match): Not here');
    expect(preview.stdout).toContain('Home.md:1 (missing): bad.md');
    const applied = await run([root, '--json', '--apply']);
    expect(applied.code).toBe(3);
    expect(JSON.parse(applied.stdout)).toMatchObject({
      unmatchedRows: [{ reason: 'no-match', row: 2 }],
      unresolvedLinks: [{ href: 'bad.md', line: 1 }],
    });
  });
  test('refuses to follow a file link out of the export', async () => {
    const root = makeTree({ [`Home ${ID}.md`]: '# Home' });
    const other = makeTree({ 'Other.md': '<aside>Do not touch</aside>' });
    symlinkSync(join(other, 'Other.md'), join(root, 'Linked.md'), 'file');
    expect((await run([root, '--apply'])).code).toBe(4);
    expect(read(other, 'Other.md')).toBe('<aside>Do not touch</aside>');
  });
  test('refuses to simplify paths in an existing brain', async () => {
    const root = makeTree({ [`Home ${ID}.md`]: '# Home', '.openknowledge/config.yml': '{}' });
    expect((await run([root, '--apply', '--strip-ids'])).code).toBe(4);
    expect(read(root, `Home ${ID}.md`)).toBe('# Home');
  });
});

test('reports a malformed CSV even when no file can change', async () => {
  const root = makeTree({ 'Work_all.csv': 'Name\nOne,Two\n' });
  const result = await run([root, '--apply']);
  expect(result.code).toBe(3);
  expect(result.stdout).toMatch(/malformed.*Work_all.csv/i);
  expect(result.stdout).not.toContain('Nothing to change');
  expect(JSON.parse((await run([root, '--apply', '--json'])).stdout)).toMatchObject({
    malformedCsvs: [join(root, 'Work_all.csv')],
    skippedTables: [],
  });
});

test('keeps both files and flags a collision even on an otherwise clean apply', async () => {
  const root = makeTree({ [`Page ${ID}.md`]: '# A', 'Page.md': '# B' });
  const result = await run([root, '--apply', '--strip-ids']);
  expect(result.code).toBe(3);
  expect(read(root, 'Page.md')).toBe('# B');
  expect(read(root, `Page ${ID}.md`)).toBe('# A');
});

test('explains a repeat preview after stripping the last export marker', async () => {
  const root = makeTree({ [`Page ${ID}.md`]: '# Page' });
  expect((await run([root, '--strip-ids', '--apply'])).code).toBe(0);
  const retry = await run([root]);
  expect(retry.code).toBe(2);
  expect(retry.stderr).toContain('--strip-ids');
});

test('refuses ID stripping in a subfolder of a local brain even with the Cloud CLI', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => vi.unstubAllEnvs());
  const root = makeTree({ '.openknowledge/config.yml': '{}', [`sub/Note ${ID}.md`]: '# Note' });
  expect((await run([join(root, 'sub'), '--apply', '--strip-ids'])).code).toBe(4);
  expect(read(root, `sub/Note ${ID}.md`)).toBe('# Note');
});

test('detects a brain with state outside its content folder', async () => {
  const home = makeTempDir('ok-cloud-home-');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => vi.unstubAllEnvs());
  const root = makeTree({ [`Note ${ID}.md`]: '# Note' });
  const state = brainStateRoot(root);
  expect(state.startsWith(home)).toBe(true);
  populateTree(state, { '.openknowledge/config.yml': '{}' });
  expect((await run([root, '--apply', '--strip-ids'])).code).toBe(4);
  expect(read(root, `Note ${ID}.md`)).toBe('# Note');
});

test('does not split two aliases into different continuations', async () => {
  const name = `Note ${ID}.md`;
  const text = `${'a'.repeat(270000)}\n\n${'b'.repeat(270000)}`;
  const root = makeTree({ [name]: text, 'sub/Other.md': '# Other' });
  symlinkSync(join('..', name), join(root, 'sub', 'Link.md'), 'file');
  expect((await run([root, '--apply'])).code).toBe(4);
  expect(read(root, name)).toBe(text);
});

test('requires link repair when removing CSVs', async () => {
  const root = makeTree({ 'Tasks_all.csv': 'Title\nFirst\n' });
  const result = await run([root, '--apply', '--only', 'tables', '--remove-csv']);
  expect(result.code).toBe(4);
  expect(result.stderr).toContain('links');
  expect(readdirSync(root)).toEqual(['Tasks_all.csv']);
});

test.each(['.open-knowledge/config.yml', '.openknowledge/local/brain-settings.yml'])(
  'refuses to rename a folder inside a brain marked by %s',
  async (marker) => {
    const root = makeTree({ [marker]: '{}', [`sub/Note ${ID}.md`]: '# Note' });
    const result = await run([join(root, 'sub'), '--apply', '--strip-ids']);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('outside');
    expect(read(root, `sub/Note ${ID}.md`)).toBe('# Note');
  },
);

test('protects a large page when a same-folder alias is a heading target', async () => {
  const name = `Note ${ID}.md`;
  const text = `${'x'.repeat(270000)}\n\n# Details\n\n${'y'.repeat(270000)}`;
  const root = makeTree({ [name]: text, 'Home.md': '[details](Alias.md#details)' });
  symlinkSync(name, join(root, 'Alias.md'), 'file');
  const result = await run([root, '--apply', '--json']);
  expect(JSON.parse(result.stdout).unsplittable).toEqual([join(root, name)]);
  expect(read(root, name)).toBe(text);
});

test('requires table conversion when removing CSVs', async () => {
  const root = makeTree({ 'Tasks_all.csv': 'Title\nFirst\n' });
  const result = await run([root, '--apply', '--only', 'links', '--remove-csv']);
  expect(result.code).toBe(4);
  expect(result.stderr).toContain('tables');
  expect(readdirSync(root)).toEqual(['Tasks_all.csv']);
});

test('leaves a CSV symlink intact when asked to remove it', async () => {
  const root = makeTree({ 'Source.csv': 'Title\nFirst\n' });
  symlinkSync('Source.csv', join(root, 'Tasks_all.csv'), 'file');
  expect((await run([root, '--apply', '--remove-csv'])).code).toBe(4);
  expect(readlinkSync(join(root, 'Tasks_all.csv'))).toBe('Source.csv');
});
