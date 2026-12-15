import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { CONTEXT_SEPARATOR } from '../packages/app/scripts/lingui-message-origins.mjs';
import { formatTable, run, selectLongMessages, summaryLine } from './report-long-strings.mjs';

const TEN_WORDS = 'one two three four five six seven eight nine ten';
const ELEVEN_WORDS = 'one two three four five six seven eight nine ten eleven';
const TWO_SENTENCES = 'Short one. Short two.';
const THREE_SENTENCES = 'Short one. Short two. Short three.';
const LONG_PLURAL =
  '{count, plural, one {# file is ready} other {# files are ready to send to the agent after you review them}}';
const SHORT_OTHER_PLURAL =
  '{count, plural, one {# file is ready to send to the agent after you review it today} other {# files}}';
const EXPLICIT_ID = 'settings.attachments.description';
const EXPLICIT_TEXT =
  'Pasted and dropped files land in this folder, which you can change for each project';

const scratch = mkdtempSync(join(tmpdir(), 'report-long-strings-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function sourceCatalog(entries) {
  return new Map(entries.map((entry) => (typeof entry === 'string' ? [entry, entry] : entry)));
}

function poText(entries) {
  const quote = (text) => JSON.stringify(text);
  const blocks = ['msgid ""\nmsgstr ""\n"Language: en\\n"'];
  for (const [msgid, msgstr, msgctxt] of entries) {
    const context = msgctxt === undefined ? '' : `msgctxt ${quote(msgctxt)}\n`;
    blocks.push(`${context}msgid ${quote(msgid)}\nmsgstr ${quote(msgstr)}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

const defaults = { words: 10, sentences: 2 };

describe('selectLongMessages', () => {
  test('reports a message over either budget and leaves one exactly at the budget', () => {
    const rows = selectLongMessages(
      sourceCatalog([TEN_WORDS, ELEVEN_WORDS, TWO_SENTENCES, THREE_SENTENCES]),
      defaults,
    );

    expect(rows.map(({ text, words, sentences }) => ({ text, words, sentences }))).toEqual([
      { text: ELEVEN_WORDS, words: 11, sentences: 1 },
      { text: THREE_SENTENCES, words: 6, sentences: 3 },
    ]);
  });

  test('moves both thresholds with the budget it is given', () => {
    const rows = selectLongMessages(sourceCatalog([TEN_WORDS, TWO_SENTENCES]), {
      words: 9,
      sentences: 1,
    });

    expect(rows.map(({ text }) => text)).toEqual([TEN_WORDS, TWO_SENTENCES]);
  });

  test('measures an explicit-id entry by its English msgstr and reports it under the id', () => {
    const rows = selectLongMessages(new Map([[EXPLICIT_ID, EXPLICIT_TEXT]]), {
      ...defaults,
      locations: new Map([[EXPLICIT_ID, [{ file: 'src/settings/Attachments.tsx', line: 12 }]]]),
    });

    expect(rows).toEqual([
      {
        key: EXPLICIT_ID,
        text: EXPLICIT_TEXT,
        words: 15,
        sentences: 1,
        locations: [{ file: 'src/settings/Attachments.tsx', line: 12 }],
      },
    ]);
  });

  test('measures a plural message by its other branch', () => {
    const rows = selectLongMessages(sourceCatalog([LONG_PLURAL, SHORT_OTHER_PLURAL]), defaults);

    expect(rows.map(({ text, words }) => ({ text, words }))).toEqual([
      { text: LONG_PLURAL, words: 13 },
    ]);
  });

  test('keeps only messages used under the --path prefix, matched on whole path segments', () => {
    const settingsMessage = `${ELEVEN_WORDS} settings`;
    const componentMessage = `${ELEVEN_WORDS} component`;
    const locations = new Map([
      [
        settingsMessage,
        [
          { file: 'src/settings/sections/Profile.tsx', line: 40 },
          { file: 'src/components/Shared.tsx', line: 7 },
        ],
      ],
      [componentMessage, [{ file: 'src/settings-legacy/Old.tsx', line: 3 }]],
    ]);
    const catalog = sourceCatalog([settingsMessage, componentMessage]);

    const rows = selectLongMessages(catalog, { ...defaults, locations, path: 'src/settings' });

    expect(rows.map(({ text, locations: found }) => ({ text, found }))).toEqual([
      {
        text: settingsMessage,
        found: [
          { file: 'src/components/Shared.tsx', line: 7 },
          { file: 'src/settings/sections/Profile.tsx', line: 40 },
        ],
      },
    ]);
  });

  test('prints each location as file:line under its row', () => {
    const rows = selectLongMessages(sourceCatalog([ELEVEN_WORDS]), {
      ...defaults,
      locations: new Map([[ELEVEN_WORDS, [{ file: 'src/settings/A.tsx', line: 9 }]]]),
    });

    const table = formatTable(rows, summaryLine(1, rows, { ...defaults, path: null }));

    expect(table.split('\n')).toEqual([
      'Scanned 1 catalog messages; 1 run over 10 words or 2 sentences.',
      '',
      'words  sentences  text',
      `   11          1  ${ELEVEN_WORDS}`,
      '                  src/settings/A.tsx:9',
    ]);
  });
});

describe('run', () => {
  test('--json prints the scanned count, the budget and each reported message', async () => {
    const catalogPath = join(scratch, 'json.po');
    writeFileSync(
      catalogPath,
      poText([
        [TEN_WORDS, TEN_WORDS],
        [EXPLICIT_ID, EXPLICIT_TEXT],
      ]),
    );
    const out = [];

    const code = await run(['--catalog', catalogPath, '--no-origins', '--json', '--words', '12'], {
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      scanned: 2,
      reported: 1,
      budget: { words: 12, sentences: 2 },
      path: null,
      messages: [{ key: EXPLICIT_ID, text: EXPLICIT_TEXT, words: 15, sentences: 1, locations: [] }],
    });
  });

  test('a msgctxt message reads as its msgid, keeps its source locations and survives --path', async () => {
    const catalogPath = join(scratch, 'context.po');
    writeFileSync(catalogPath, poText([[ELEVEN_WORDS, '', 'person']]));
    const out = [];

    const code = await run(['--catalog', catalogPath, '--path', 'src/settings'], {
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
      locate: async () =>
        new Map([
          [
            `person${CONTEXT_SEPARATOR}${ELEVEN_WORDS}`,
            [{ file: 'src/settings/sections/Profile.tsx', line: 5 }],
          ],
        ]),
    });

    expect(code).toBe(0);
    expect(out.join('\n').split('\n')).toEqual([
      'Scanned 1 catalog messages; 1 run over 10 words or 2 sentences used under src/settings.',
      '',
      'words  sentences  text',
      `   11          1  ${ELEVEN_WORDS}`,
      '                  src/settings/sections/Profile.tsx:5',
    ]);
  });

  test('a --path that no message is used under is a usage error naming what the prefix is relative to', async () => {
    const catalogPath = join(scratch, 'path.po');
    writeFileSync(catalogPath, poText([[ELEVEN_WORDS, ELEVEN_WORDS]]));
    const out = [];
    const err = [];

    const code = await run(['--catalog', catalogPath, '--path', 'packages/app/src/settings'], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      locate: async () =>
        new Map([[ELEVEN_WORDS, [{ file: 'src/settings/sections/Profile.tsx', line: 5 }]]]),
    });

    expect(code).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain(
      'no message is used under packages/app/src/settings; --path is relative to packages/app',
    );
  });
});

describe('report-long-strings CLI', () => {
  const cli = fileURLToPath(new URL('./report-long-strings.mjs', import.meta.url));
  const invoke = (args) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });

  test('a real run on a small catalog with --no-origins exits 0 and prints the counts', () => {
    const catalogPath = join(scratch, 'cli.po');
    writeFileSync(
      catalogPath,
      poText([
        [TEN_WORDS, TEN_WORDS],
        [ELEVEN_WORDS, ELEVEN_WORDS],
        [THREE_SENTENCES, THREE_SENTENCES],
        [EXPLICIT_ID, EXPLICIT_TEXT],
      ]),
    );

    const result = invoke(['--catalog', catalogPath, '--no-origins']);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n')[0]).toBe(
      'Scanned 4 catalog messages; 3 run over 10 words or 2 sentences.',
    );
    expect(result.stdout).toContain(`   15          1  ${EXPLICIT_TEXT}`);
  });

  test('a usage error exits non-zero and names the bad argument', () => {
    const result = invoke(['--words', 'ten']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--words takes a whole number, got ten');
  });

  test('an unreadable catalog exits non-zero and names the file', () => {
    const missing = join(scratch, 'missing.po');

    const result = invoke(['--catalog', missing, '--no-origins']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`could not read the catalog ${missing}`);
  });
});
