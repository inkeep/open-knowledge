import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const DYNAMIC_IMPORT = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
const TEST_SOURCE = /\.(test|spec)\.tsx?$/;
const MODULE_SOURCE = /\.tsx?$/;
const MODULE_SUFFIXES = ['', '.tsx', '.ts', '/index.tsx', '/index.ts'];

function moduleSources(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    if (name === 'node_modules') continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) found.push(...moduleSources(path));
    else if (MODULE_SOURCE.test(name) && !TEST_SOURCE.test(name)) found.push(path);
  }
  return found;
}

function resolveImport(srcDir: string, importer: string, specifier: string): string | undefined {
  const base = specifier.startsWith('@/')
    ? join(srcDir, specifier.slice(2))
    : specifier.startsWith('.')
      ? resolve(dirname(importer), specifier)
      : undefined;
  if (base === undefined) return undefined;
  return MODULE_SUFFIXES.map((suffix) => `${base}${suffix}`).find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

export function lazyLoadTargets(srcDir: string): string[] {
  const targets = new Set<string>();
  for (const source of moduleSources(srcDir)) {
    const text = readFileSync(source, 'utf8');
    if (!text.includes('lazyWithPreload(') && !text.includes('lazyModule(')) continue;
    for (const [, specifier] of text.matchAll(DYNAMIC_IMPORT)) {
      const target = resolveImport(srcDir, source, specifier);
      if (target !== undefined) targets.add(target);
    }
  }
  return [...targets].sort();
}
