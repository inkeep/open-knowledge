import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Project } from 'ts-morph';
import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';
import { DOCS_ROOT, FOREIGN_API_ORIGINS, SCAN_ROOTS } from './api-callers.reads.ts';
import {
  type ApiCallerComparison,
  type ApiLiteral,
  compareApiLiterals,
  extractApiLiterals,
  extractDocsApiPaths,
} from './api-literals.test-helper.ts';
import { UNVERSIONED_ROUTES } from './http/unversioned-routes.test-helper.ts';

const OK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function repoPath(path: string): string {
  return relative(OK_ROOT, path).split(sep).join('/');
}

const TABLE_MODULE = repoPath(fileURLToPath(new URL('./api-callers.reads.ts', import.meta.url)));

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const DOCS_EXTENSIONS = ['.md', '.mdx'];

function walk(root: string, accept: (path: string) => boolean): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (accept(path)) files.push(repoPath(path));
    }
  };
  visit(join(OK_ROOT, root));
  return files.sort();
}

function isScannedSource(path: string): boolean {
  return (
    SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)) &&
    !path.endsWith('.d.ts') &&
    !isTestOnlySourceFile(path) &&
    !path.split('/').some((segment) => segment === 'tests' || segment === 'locales')
  );
}

export function newBrain(): Project {
  return new Project({
    useInMemoryFileSystem: true,
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    compilerOptions: { noLib: true, allowJs: false, jsx: 4 },
  });
}

export function literalsOf(project: Project, file: string, text: string): readonly ApiLiteral[] {
  return extractApiLiterals(project.createSourceFile(file, text, { overwrite: true }), file);
}

export const known = [...UNVERSIONED_ROUTES.map(({ path }) => path), '/api/browser-reports'];

export function describeSite({
  file,
  line,
  text,
}: {
  file: string;
  line: number;
  text: string;
}): string {
  return `${file}:${line}  ${text.length > 90 ? `${text.slice(0, 87)}...` : text}`;
}

export interface Scan {
  readonly byRoot: ReadonlyMap<string, ApiCallerComparison>;
  readonly scannedSources: ReadonlyMap<string, readonly string[]>;
}

export function scanRepository(roots: readonly string[] = SCAN_ROOTS): Scan {
  const project = newBrain();
  const byRoot = new Map<string, ApiCallerComparison>();
  const scannedSources = new Map<string, readonly string[]>();
  for (const root of roots) {
    const literals: ApiLiteral[] = [];
    const files = walk(root, isScannedSource);
    scannedSources.set(root, files);
    for (const file of files) {
      if (file === TABLE_MODULE) continue;
      const text = readFileSync(join(OK_ROOT, file), 'utf-8');
      if (!text.includes('/api')) continue;
      const sourceFile = project.createSourceFile(file, text, { overwrite: true });
      literals.push(...extractApiLiterals(sourceFile, file));
    }
    byRoot.set(root, compareApiLiterals(literals, known, FOREIGN_API_ORIGINS));
  }
  const docs = walk(DOCS_ROOT, (path) =>
    DOCS_EXTENSIONS.some((extension) => path.endsWith(extension)),
  ).flatMap((file) => extractDocsApiPaths(file, readFileSync(join(OK_ROOT, file), 'utf-8')));
  byRoot.set(DOCS_ROOT, compareApiLiterals(docs, known, FOREIGN_API_ORIGINS));
  return { byRoot, scannedSources };
}
