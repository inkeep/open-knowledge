import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../../test-support/test-only-source-file.mjs';
import {
  CHUNK_RECOVERY_BOUNDARIES,
  DYNAMIC_IMPORT_FAILURE_LITERALS,
  LAZY_HOST_FILES,
} from './chunk-recovery-boundaries.manifest.ts';
import { CHUNK_SCAN_SOURCE_DIR } from './chunk-recovery-boundary-coverage.reads.ts';

const APP_ROOT = join(import.meta.dirname, '..', '..');
const SRC_ROOT = join(APP_ROOT, CHUNK_SCAN_SOURCE_DIR);
const CLASSIFIER_PATH = join(SRC_ROOT, 'lib', 'chunk-load-error.ts');

const BOUNDARY_RENDER_PATTERN = /<ErrorBoundary[\s>]/;
const BOUNDARY_RENDER_PATTERN_GLOBAL = /<ErrorBoundary[\s>]/g;
const LAZY_SITE_PATTERN = /(^|[^a-zA-Z])lazy\(|lazyWithPreload\(|lazyModule\(/m;
const TEST_TIER_PATTERNS = {
  'dom-behavioral': /\.dom\.test\.tsx?$/,
  'browser-behavioral': /\.browser\.test\.tsx?$/,
  'e2e-behavioral': /\.e2e\.ts$/,
} as const;

function isProductionSource(name: string): boolean {
  if (!name.endsWith('.ts') && !name.endsWith('.tsx')) return false;
  return !isTestOnlySourceFile(name);
}

function listProductionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listProductionSources(full));
      continue;
    }
    if (isProductionSource(entry)) out.push(full);
  }
  return out;
}

function toManifestPath(absolute: string): string {
  return relative(APP_ROOT, absolute).split(sep).join('/');
}

function scanFor(pattern: RegExp): string[] {
  return listProductionSources(SRC_ROOT)
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map(toManifestPath)
    .sort();
}

function countBoundaryRendersPerFile(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of listProductionSources(SRC_ROOT)) {
    const sites = [...readFileSync(file, 'utf8').matchAll(BOUNDARY_RENDER_PATTERN_GLOBAL)].length;
    if (sites > 0) counts.set(toManifestPath(file), sites);
  }
  return counts;
}

function filesWithDynamicImportFailureLiteral(): string[] {
  return listProductionSources(SRC_ROOT)
    .filter((file) => {
      const source = readFileSync(file, 'utf8');
      return DYNAMIC_IMPORT_FAILURE_LITERALS.some((literal) => source.includes(literal));
    })
    .map(toManifestPath)
    .sort();
}

describe('chunk-recovery boundary coverage', () => {
  test('the scan has inputs (sanity: boundaries and lazy sites are both found)', () => {
    expect(scanFor(BOUNDARY_RENDER_PATTERN).length).toBeGreaterThan(0);
    expect(scanFor(LAZY_SITE_PATTERN).length).toBeGreaterThan(0);
    expect(CHUNK_RECOVERY_BOUNDARIES.length).toBeGreaterThan(0);
    expect(LAZY_HOST_FILES.length).toBeGreaterThan(0);
  });

  test('every error-boundary render site in packages/app/src has its own manifest entry', () => {
    const declared = new Map<string, number>();
    for (const entry of CHUNK_RECOVERY_BOUNDARIES) {
      declared.set(entry.file, (declared.get(entry.file) ?? 0) + 1);
    }
    const onDisk = countBoundaryRendersPerFile();
    const mismatches: string[] = [];
    for (const file of new Set([...declared.keys(), ...onDisk.keys()])) {
      const sites = onDisk.get(file) ?? 0;
      const entries = declared.get(file) ?? 0;
      if (sites !== entries) {
        mismatches.push(
          `${file}: ${sites} <ErrorBoundary> render site(s), ${entries} manifest entr(y/ies)`,
        );
      }
    }
    expect(mismatches.sort()).toEqual([]);
  });

  test('every lazy site host in packages/app/src is declared in the manifest', () => {
    const declared = new Set(LAZY_HOST_FILES);
    const undeclared = scanFor(LAZY_SITE_PATTERN).filter((file) => !declared.has(file));
    expect(undeclared).toEqual([]);
  });

  test('every declared lazy site host still contains a lazy site', () => {
    const onDisk = new Set(scanFor(LAZY_SITE_PATTERN));
    const stale = LAZY_HOST_FILES.filter((file) => !onDisk.has(file));
    expect(stale).toEqual([]);
  });

  test('manifest entries are unique and carry a non-empty note', () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const entry of CHUNK_RECOVERY_BOUNDARIES) {
      const key = `${entry.id}|${entry.file}`;
      if (seen.has(key)) problems.push(`duplicate entry: ${key}`);
      seen.add(key);
      if (entry.note.trim() === '') problems.push(`empty note: ${entry.id}`);
    }
    expect(problems).toEqual([]);
  });

  test('every mountable boundary names a test file of its declared tier that exists', () => {
    const problems: string[] = [];
    for (const entry of CHUNK_RECOVERY_BOUNDARIES) {
      if (entry.coverage === 'not-separately-mountable') {
        if (entry.testPath !== undefined) {
          problems.push(`${entry.id}: names ${entry.testPath} but is not separately mountable`);
        }
        continue;
      }
      if (entry.testPath === undefined) {
        problems.push(`${entry.id}: names no test`);
      } else if (!TEST_TIER_PATTERNS[entry.coverage].test(entry.testPath)) {
        problems.push(`${entry.id}: ${entry.testPath} is not a ${entry.coverage} test`);
      } else if (!existsSync(join(APP_ROOT, entry.testPath))) {
        problems.push(`${entry.id}: ${entry.testPath} does not exist`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("the definition-site literals are exactly the classifier's alternatives", () => {
    const classifier = /const CHUNK_LOAD_FAILURE =\s*\/(.+)\/i;/.exec(
      readFileSync(CLASSIFIER_PATH, 'utf8'),
    );
    expect(
      classifier,
      `${CLASSIFIER_PATH} no longer declares \`const CHUNK_LOAD_FAILURE = /…/i\`. This guard scrapes the alternatives out of that exact declaration, so a rename or a switch to \`new RegExp(...)\` needs the pattern above updated in lock-step.`,
    ).not.toBeNull();
    expect(classifier?.[1]?.split('|').sort()).toEqual([...DYNAMIC_IMPORT_FAILURE_LITERALS].sort());
  });

  test('the dynamic-import failure classification has at most one definition site', () => {
    const sites = filesWithDynamicImportFailureLiteral();
    if (sites.length > 1) {
      throw new Error(
        `The stale-chunk classification is spelled out in ${sites.length} files. Every boundary must route through one shared definition site instead of carrying its own copy:\n${sites
          .map((file) => `  ${file}`)
          .join('\n')}`,
      );
    }
    expect(sites.length).toBeLessThanOrEqual(1);
  });
});
