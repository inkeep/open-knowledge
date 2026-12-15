#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  FIELD_DESCRIPTION_WORDS,
  measureMessage,
  TOOLTIP_SENTENCES,
} from '../lint-plugins/ok-rules/copy-measure.mjs';
import {
  CONTEXT_SEPARATOR,
  messageLocations,
} from '../packages/app/scripts/lingui-message-origins.mjs';
import { parsePoCatalog } from './check-i18n-new-string-translations.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_ROOT = join(OK_ROOT, 'packages/app');
const ENGLISH_CATALOG = join(APP_ROOT, 'src/locales/en/messages.po');

const USAGE = `Usage: node scripts/report-long-strings.mjs [options]

Lists English catalog messages over the length budgets, longest first.

  --words <n>        report messages over n words (default ${FIELD_DESCRIPTION_WORDS})
  --sentences <n>    report messages over n sentences (default ${TOOLTIP_SENTENCES})
  --path <prefix>    keep messages used under a path relative to packages/app, such as src/settings
  --json             print JSON instead of a table
  --no-origins       skip source extraction, so no file:line locations
  --catalog <file>   read this .po catalog instead of the English app catalog
  --help             print this usage`;

export class UsageError extends Error {}

function count(flag, value) {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new UsageError(`${flag} takes a whole number, got ${value ?? 'nothing'}`);
  }
  return Number(value);
}

function flagValue(flag, value) {
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`${flag} takes a value`);
  }
  return value;
}

export function parseArgs(argv) {
  const options = {
    words: FIELD_DESCRIPTION_WORDS,
    sentences: TOOLTIP_SENTENCES,
    path: null,
    json: false,
    origins: true,
    catalog: ENGLISH_CATALOG,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--words':
        options.words = count(flag, argv[++index]);
        break;
      case '--sentences':
        options.sentences = count(flag, argv[++index]);
        break;
      case '--path':
        options.path = flagValue(flag, argv[++index]).replace(/\/+$/, '');
        break;
      case '--catalog':
        options.catalog = resolve(flagValue(flag, argv[++index]));
        break;
      case '--json':
        options.json = true;
        break;
      case '--no-origins':
        options.origins = false;
        break;
      case '--help':
        options.help = true;
        break;
      default:
        throw new UsageError(`unknown argument ${flag}`);
    }
  }
  if (options.path !== null && !options.origins) {
    throw new UsageError('--path filters by source location, which --no-origins skips');
  }
  return options;
}

function englishText(key, msgstr) {
  const msgid = key.slice(key.indexOf(CONTEXT_SEPARATOR) + 1);
  return msgstr === '' ? msgid : msgstr;
}

function isUnder(file, prefix) {
  return file === prefix || file.startsWith(`${prefix}/`);
}

function usedUnder(locations, prefix) {
  for (const found of locations.values()) {
    if (found.some(({ file }) => isUnder(file, prefix))) return true;
  }
  return false;
}

export function selectLongMessages(catalog, { words, sentences, locations = null, path = null }) {
  const rows = [];
  for (const [key, msgstr] of catalog) {
    const text = englishText(key, msgstr);
    const measured = measureMessage(text);
    if (measured.words <= words && measured.sentences <= sentences) continue;
    const found = locations?.get(key) ?? [];
    if (path !== null && !found.some(({ file }) => isUnder(file, path))) continue;
    rows.push({
      key,
      text,
      words: measured.words,
      sentences: measured.sentences,
      locations: [...found].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    });
  }
  return rows.sort(
    (a, b) => b.words - a.words || b.sentences - a.sentences || a.text.localeCompare(b.text),
  );
}

export function summaryLine(scanned, rows, { words, sentences, path }) {
  const where = path === null ? '' : ` used under ${path}`;
  return `Scanned ${scanned} catalog messages; ${rows.length} run over ${words} words or ${sentences} sentences${where}.`;
}

export function formatTable(rows, summary) {
  const lines = [summary];
  if (rows.length > 0) lines.push('', 'words  sentences  text');
  for (const row of rows) {
    lines.push(
      `${String(row.words).padStart(5)}  ${String(row.sentences).padStart(9)}  ${row.text}`,
    );
    for (const { file, line } of row.locations) lines.push(`${' '.repeat(18)}${file}:${line}`);
  }
  return lines.join('\n');
}

export function formatJson(rows, scanned, { words, sentences, path }) {
  return JSON.stringify(
    {
      scanned,
      reported: rows.length,
      budget: { words, sentences },
      path,
      messages: rows.map(({ key, text, words: w, sentences: s, locations }) => ({
        key,
        text,
        words: w,
        sentences: s,
        locations,
      })),
    },
    null,
    2,
  );
}

export async function run(argv, { stdout, stderr, locate = messageLocations }) {
  const usageError = (message) => {
    stderr(`report-long-strings: ${message}\n\n${USAGE}`);
    return 2;
  };
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return usageError(error.message);
  }
  if (options.help) {
    stdout(USAGE);
    return 0;
  }
  let catalog;
  try {
    catalog = parsePoCatalog(readFileSync(options.catalog, 'utf8'));
  } catch (error) {
    stderr(`report-long-strings: could not read the catalog ${options.catalog}: ${error.message}`);
    return 1;
  }
  const locations = options.origins ? await locate(APP_ROOT) : null;
  if (options.path !== null && !usedUnder(locations, options.path)) {
    return usageError(
      `no message is used under ${options.path}; --path is relative to packages/app, such as src/settings`,
    );
  }
  const rows = selectLongMessages(catalog, { ...options, locations });
  stdout(
    options.json
      ? formatJson(rows, catalog.size, options)
      : formatTable(rows, summaryLine(catalog.size, rows, options)),
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  });
}
