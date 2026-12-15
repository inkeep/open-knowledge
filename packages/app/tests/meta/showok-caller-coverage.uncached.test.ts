import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../../test-support/test-only-source-file.mjs';

import { CLI_SCAN_ROOT, SERVER_SCAN_ROOT } from './showok-caller-coverage.reads';

const SERVER_SRC_ROOT = join(import.meta.dirname, '../../../..', SERVER_SCAN_ROOT);
const CLI_SRC_ROOT = join(import.meta.dirname, '../../../..', CLI_SCAN_ROOT);
const CONTENT_FILTER_PATH = join(SERVER_SRC_ROOT, 'content-filter.ts');
const SHOW_ALL_WALK_PATH = join(SERVER_SRC_ROOT, 'show-all-walk.ts');
const ALLOWED_FILES = new Set([CONTENT_FILTER_PATH, SHOW_ALL_WALK_PATH]);

function isUnsanctionedCaller(file: string, source: string): boolean {
  return !ALLOWED_FILES.has(file) && /\bshowOk\b/.test(source);
}

function listProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listProductionTsFiles(full));
    } else if (st.isFile() && entry.endsWith('.ts') && !isTestOnlySourceFile(entry)) {
      out.push(full);
    }
  }
  return out;
}

function sliceRegion(source: string, startAnchor: string, endAnchor: RegExp): [number, number] {
  const start = source.indexOf(startAnchor);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + startAnchor.length);
  const endMatch = endAnchor.exec(rest);
  expect(endMatch).not.toBeNull();
  const end = start + startAnchor.length + (endMatch?.index ?? 0);
  return [start, end];
}

describe('showOk caller coverage', () => {
  test('sanctions the exact walk file while rejecting adjacent callers', () => {
    const source = 'const showOk = true;';
    const adjacentFile = join(SERVER_SRC_ROOT, 'show-all-walk-copy.ts');
    const callers = [SHOW_ALL_WALK_PATH, adjacentFile];
    expect(callers.filter((file) => isUnsanctionedCaller(file, source))).toEqual([adjacentFile]);
    expect(isUnsanctionedCaller(adjacentFile, 'const showOkay = true;')).toBe(false);
  });

  test('no server/cli production file outside the sanctioned files names showOk', () => {
    const offenders: string[] = [];
    for (const root of [SERVER_SRC_ROOT, CLI_SRC_ROOT]) {
      const files = listProductionTsFiles(root);
      expect(files.length, root).toBeGreaterThan(0);
      for (const file of files) {
        if (isUnsanctionedCaller(file, readFileSync(file, 'utf8'))) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every showOk occurrence in show-all-walk.ts sits in an authorized region', () => {
    const source = readFileSync(SHOW_ALL_WALK_PATH, 'utf8');
    const [walkStart, walkEnd] = sliceRegion(
      source,
      'export interface StreamShowAllOpts',
      /export async function walkContentDirForShowAll/,
    );
    const outside: string[] = [];
    for (const match of source.matchAll(/\bshowOk\b/g)) {
      const offset = match.index ?? 0;
      const inWalk = offset >= walkStart && offset < walkEnd;
      if (!inWalk) {
        const line = source.slice(0, offset).split('\n').length;
        outside.push(
          `show-all-walk.ts:${line} — showOk outside the walk-opts region. ` +
            'Only the tree-listing path may pass the flag; a new consumer needs a deliberate ' +
            'spec decision, not a new call site.',
        );
      }
    }

    expect(outside).toEqual([]);
  });

  test('the sanctioned surfaces still exist (allowlist-rot guard)', () => {
    expect(readFileSync(CONTENT_FILTER_PATH, 'utf8')).toContain('showOk?: boolean');
  });
});
