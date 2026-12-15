import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';

import { SOURCE_SCAN_ROOT } from './brain-action-authority.reads';

const packagesDir = join(import.meta.dirname, '../../..', SOURCE_SCAN_ROOT);
const definitionFile = 'server/src/brain-action-authority.ts';
const sanctionedCalls = {
  withAssetRenameCompensation: 'server/src/brain-pages/move.ts',
  withSkillCopySync: 'server/src/skills-served/copy-sync.ts',
  withFolderSyncOperationBookkeeping: 'server/src/folder-sync/operations.ts',
  withFileSystemIntake: 'local-brain/src/moved-references.ts',
} as const;
const skippedDirectories = new Set(['node_modules', 'dist', '__mocks__']);

function productionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return skippedDirectories.has(entry.name) || entry.name.startsWith('.')
        ? []
        : productionSources(path);
    return /\.(?:[cm]?ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts') &&
      !isTestOnlySourceFile(entry.name)
      ? [path]
      : [];
  });
}

function occurrences(text: string, name: string): number {
  return text.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
}

test('every unscoped completion the authority module exports is a sanctioned one', () => {
  const definition = readFileSync(join(packagesDir, definitionFile), 'utf8');
  const unscoped = [
    ...definition.matchAll(
      /export function (\w+)<T>\(run: \(\) => T\): T \{\s*return boundActionRequests\.run\(false, run\);/g,
    ),
  ].map(([, name]) => name);
  expect(unscoped.length).toBeGreaterThan(0);
  expect(definition.match(/boundActionRequests\.run\(false\b/g)).toHaveLength(unscoped.length);
  expect(unscoped.sort()).toEqual(Object.keys(sanctionedCalls).sort());
});

test('each unscoped completion appears only in its sanctioned file, as one plain import and one call', () => {
  const sources = productionSources(packagesDir).map((file) => ({
    file: relative(packagesDir, file).split(sep).join('/'),
    text: readFileSync(file, 'utf8'),
  }));
  expect(sources.some(({ file }) => file === definitionFile)).toBe(true);
  expect(sources.some(({ file }) => file.startsWith('app/src/build/'))).toBe(true);
  const references = Object.fromEntries(
    Object.keys(sanctionedCalls).map((name) => [
      name,
      Object.fromEntries(
        sources
          .filter(({ file }) => file !== definitionFile)
          .map(({ file, text }) => [file, occurrences(text, name)] as const)
          .filter(([, count]) => count > 0),
      ),
    ]),
  );
  expect(references).toEqual(
    Object.fromEntries(
      Object.entries(sanctionedCalls).map(([name, file]) => [name, { [file]: 2 }]),
    ),
  );
});
