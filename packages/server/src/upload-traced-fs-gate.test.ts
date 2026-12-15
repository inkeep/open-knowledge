import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Node, Project, type SourceFile, SyntaxKind } from 'ts-morph';
import { afterEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

const UPLOAD_PATH_FILES = [
  'local-uploads.ts',
  'services/assets.ts',
  'upload-staging.ts',
  'upload-streaming.ts',
  'storage/local-asset-store.ts',
] as const;

const OFF_UPLOAD_PATH_WRITERS = new Set(['fs-traced.ts', 'telemetry-file-sink.ts']);

const TRACED_WRITE_IMPORT = /import\s*\{([^}]*)\}\s*from\s*'[^']*fs-traced\.ts'/gs;

function importsTracedWriteWrapper(source: string): boolean {
  TRACED_WRITE_IMPORT.lastIndex = 0;
  for (const match of source.matchAll(TRACED_WRITE_IMPORT)) {
    const named = match[1]?.split(',').map((token) => token.trim()) ?? [];
    if (named.some((token) => token.startsWith('traced'))) return true;
  }
  return false;
}

const FS_MODULES = ['node:fs', 'node:fs/promises', 'fs', 'fs/promises'] as const;
const FS_MODULE_SET: ReadonlySet<string> = new Set(FS_MODULES);
const FS_IMPORT_PREFILTER = new RegExp(
  `from\\s*'(?:${FS_MODULES.map((specifier) => specifier.replace('/', '\\/')).join('|')})'`,
);

function importsAnyFsModule(source: string): boolean {
  return FS_IMPORT_PREFILTER.test(source);
}

const WRITE_CLASS_FS_NAMES = new Set<string>([
  'appendFile',
  'appendFileSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'createWriteStream',
  'link',
  'linkSync',
  'mkdir',
  'mkdirSync',
  'rename',
  'renameSync',
  'rm',
  'rmdir',
  'rmdirSync',
  'rmSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'writeFile',
  'writeFileSync',
]);

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

function importedFsModule(decl: Node): string | null {
  if (!Node.isImportDeclaration(decl)) return null;
  const specifier = decl.getModuleSpecifierValue();
  return FS_MODULE_SET.has(specifier) ? specifier : null;
}

function analyzeSourceFile(rel: string, sf: SourceFile): Violation[] {
  const violations: Violation[] = [];
  const fsNamespaceAliases = new Set<string>();

  for (const decl of sf.getImportDeclarations()) {
    const fsModule = importedFsModule(decl);
    if (fsModule === null) continue;
    if (decl.isTypeOnly()) continue;

    for (const spec of decl.getNamedImports()) {
      if (spec.isTypeOnly()) continue;
      const name = spec.getName();
      if (!WRITE_CLASS_FS_NAMES.has(name)) continue;
      violations.push({
        file: rel,
        line: spec.getStartLineNumber(),
        detail: `imports the write-class \`${name}\` from '${fsModule}'`,
      });
    }

    const namespaceImport = decl.getNamespaceImport();
    if (namespaceImport) fsNamespaceAliases.add(namespaceImport.getText());
    const defaultImport = decl.getDefaultImport();
    if (defaultImport) fsNamespaceAliases.add(defaultImport.getText());
  }

  if (fsNamespaceAliases.size > 0) {
    for (const access of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
      const object = access.getExpression();
      if (!object.isKind(SyntaxKind.Identifier)) continue;
      if (!fsNamespaceAliases.has(object.getText())) continue;
      const name = access.getName();
      if (!WRITE_CLASS_FS_NAMES.has(name)) continue;
      violations.push({
        file: rel,
        line: access.getStartLineNumber(),
        detail: `reaches the write-class \`${name}\` through the namespace import \`${object.getText()}\``,
      });
    }
  }

  return violations;
}

function newBrain(): Project {
  return new Project({
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: { noLib: true, allowJs: false },
  });
}

function plant(source: string, name = 'planted.ts'): Violation[] {
  return analyzeSourceFile(name, newBrain().createSourceFile(name, source));
}

function scanOnDisk(
  baseDir: string,
  files: readonly string[],
): { violations: Violation[]; scanned: number } {
  const brain = newBrain();
  const admitted: Array<readonly [string, SourceFile]> = [];
  for (const rel of files) {
    const abs = join(baseDir, rel);
    expect(existsSync(abs), `${rel} no longer exists — re-point this gate`).toBe(true);
    if (!importsAnyFsModule(readFileSync(abs, 'utf8'))) continue;
    admitted.push([rel, brain.addSourceFileAtPath(abs)] as const);
  }
  return {
    violations: admitted.flatMap(([rel, sf]) => analyzeSourceFile(rel, sf)),
    scanned: admitted.length,
  };
}

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop() as string, { recursive: true, force: true });
  }
});

describe('upload-path traced-fs gate', () => {
  it('no upload-path file writes to disk outside the traced wrappers', () => {
    const { violations, scanned } = scanOnDisk(here, UPLOAD_PATH_FILES);
    expect(scanned).toBeGreaterThan(0);

    if (violations.length > 0) {
      const lines = violations.map((v) => `  ${v.file}:${v.line} — ${v.detail}`).join('\n');
      throw new Error(
        `Found ${violations.length} untraced disk-write import(s) on the upload path:\n${lines}\n` +
          `Every server-side disk write emits an fs.* span: route it through the traced wrapper in fs-traced.ts.`,
      );
    }
  });

  it("every disk-writing module reachable through this package's runtime relative imports is scanned", () => {
    const brain = newBrain();
    const unscanned: string[] = [];
    const visited = new Set<string>();
    const firstHop = new Set<string>();
    const queue: Array<readonly [string, number]> = UPLOAD_PATH_FILES.map(
      (rel) => [rel, 0] as const,
    );
    while (queue.length > 0) {
      const [rel, depth] = queue.shift() as readonly [string, number];
      const sf = brain.addSourceFileAtPath(join(here, rel));
      for (const decl of sf.getImportDeclarations()) {
        if (decl.isTypeOnly()) continue;
        const specifier = decl.getModuleSpecifierValue();
        if (!specifier.startsWith('.')) continue;
        const target = relative(here, resolve(dirname(join(here, rel)), specifier));
        const abs = join(here, target);
        if (!existsSync(abs)) continue;
        if (UPLOAD_PATH_FILES.includes(target as (typeof UPLOAD_PATH_FILES)[number])) continue;
        if (OFF_UPLOAD_PATH_WRITERS.has(target)) continue;
        if (depth === 0) firstHop.add(target);
        if (visited.has(target)) continue;
        visited.add(target);
        const source = readFileSync(abs, 'utf8');
        const writesRaw =
          importsAnyFsModule(source) &&
          analyzeSourceFile(target, brain.addSourceFileAtPath(abs)).length > 0;
        if (!writesRaw && !importsTracedWriteWrapper(source)) {
          queue.push([target, depth + 1] as const);
          continue;
        }
        unscanned.push(`${rel} -> ${target}`);
      }
    }
    const beyondFirstHop = [...visited].filter((target) => !firstHop.has(target));
    expect(
      beyondFirstHop.length,
      'the walk never left the first hop — a one-hop loop would pass this gate',
    ).toBeGreaterThan(0);
    if (unscanned.length > 0) {
      throw new Error(
        `These modules write to disk and are reachable from an upload-path file through this ` +
          `package's runtime relative imports, but UPLOAD_PATH_FILES does not scan them:\n  ${unscanned.join('\n  ')}\n` +
          `Add each to UPLOAD_PATH_FILES, or to OFF_UPLOAD_PATH_WRITERS when its writes serve another path.`,
      );
    }
  });

  it('admits every declared fs specifier through the on-disk prefilter, bare forms included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-fs-gate-prefilter-'));
    scratchDirs.push(dir);
    const files = FS_MODULES.map((specifier, index) => {
      const rel = `bare-${index}.ts`;
      writeFileSync(
        join(dir, rel),
        `import { unlinkSync } from '${specifier}';\nexport const drop = unlinkSync;\n`,
      );
      return rel;
    });

    const { violations, scanned } = scanOnDisk(dir, files);
    expect(scanned).toBe(FS_MODULES.length);
    expect(violations).toHaveLength(FS_MODULES.length);
    expect(violations.map((violation) => violation.file).sort()).toEqual([...files].sort());
  });

  it('catches a named write-class import (planted positive)', () => {
    const violations = plant(
      `import { createWriteStream, unlinkSync } from 'node:fs';
       import { rm } from 'node:fs/promises';
       export const sink = { createWriteStream, unlinkSync, rm };`,
    );
    expect(violations).toHaveLength(3);
    expect(violations[0]?.detail).toContain('createWriteStream');
  });

  it('catches an aliased and a namespace-reached write-class (planted positives)', () => {
    const aliased = plant(
      `import { unlinkSync as drop } from 'node:fs';
       export function clean(p: string) { drop(p); }`,
    );
    expect(aliased).toHaveLength(1);
    expect(aliased[0]?.detail).toContain('unlinkSync');

    const namespaced = plant(
      `import * as fs from 'node:fs';
       export function clean(p: string) { fs.statSync(p); fs.unlinkSync(p); }`,
    );
    expect(namespaced).toHaveLength(1);
    expect(namespaced[0]?.detail).toContain('namespace import');
  });

  it('passes read-class imports, type-only imports and the traced wrappers (negative controls)', () => {
    expect(
      plant(
        `import type { WriteStream } from 'node:fs';
         import { type Dirent, createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
         import { readdir, stat } from 'node:fs/promises';
         import { tracedCreateWriteStream, tracedUnlinkSync } from './fs-traced.ts';
         export function stage(p: string): WriteStream {
           const entries: Dirent[] = [];
           void entries; void createReadStream; void existsSync; void readFileSync;
           void statSync; void readdir; void stat; void tracedUnlinkSync;
           return tracedCreateWriteStream(p);
         }`,
      ),
    ).toHaveLength(0);
  });
});
