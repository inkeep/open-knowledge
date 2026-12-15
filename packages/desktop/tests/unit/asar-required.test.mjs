import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findMissingRequirements,
  REQUIRED_WORKSPACE_ENTRIES,
} from '../../scripts/lib/asar-required.mjs';

const desktopRoot = join(import.meta.dirname, '../..');

function file() {
  return { size: 1, offset: '0' };
}

function dir(files) {
  return { files };
}

function pkgWithEntry(entry) {
  const segments = entry.split('/');
  let node = file();
  for (const segment of segments.reverse()) node = dir({ [segment]: node });
  return dir({ 'package.json': file(), ...node.files });
}

function completeHeader() {
  const inkeep = {};
  for (const [name, entry] of Object.entries(REQUIRED_WORKSPACE_ENTRIES)) {
    inkeep[name.split('/')[1]] = pkgWithEntry(entry);
  }
  return dir({
    out: dir({}),
    node_modules: dir({
      pino: dir({ 'package.json': file() }),
      'electron-updater': dir({ 'package.json': file() }),
      'node-pty': dir({ 'package.json': file() }),
      '@inkeep': dir(inkeep),
    }),
  });
}

describe('asar workspace requirements', () => {
  it('accepts an asar whose workspace packages ship their built entries', () => {
    const result = findMissingRequirements(completeHeader());
    expect(result).toEqual({ nodeModulesMissing: false, missingPackages: [], missingEntries: [] });
  });

  it('reports a workspace package that shipped without its dist (PRD-8798 shape)', () => {
    const header = completeHeader();
    header.files.node_modules.files['@inkeep'].files['openknowledge-daemon'] = dir({
      'package.json': file(),
      src: dir({ 'index.ts': file() }),
    });
    const result = findMissingRequirements(header);
    expect(result.missingEntries).toEqual([
      '@inkeep/openknowledge-daemon/dist/index.mjs (package present, built entry missing)',
    ]);
  });

  it('reports a workspace package that is absent from the asar', () => {
    const header = completeHeader();
    delete header.files.node_modules.files['@inkeep'].files['openknowledge-local-brain'];
    const result = findMissingRequirements(header);
    expect(result.missingEntries).toEqual(['@inkeep/openknowledge-local-brain (package absent)']);
  });

  it('rejects a directory where the entry file should be', () => {
    const header = completeHeader();
    header.files.node_modules.files['@inkeep'].files['openknowledge-core'].files.dist.files[
      'index.mjs'
    ] = dir({});
    expect(findMissingRequirements(header).missingEntries).toHaveLength(1);
  });

  it('flags a missing node_modules tree before any package check', () => {
    expect(findMissingRequirements(dir({ out: dir({}) }))).toEqual({
      nodeModulesMissing: true,
      missingPackages: [],
      missingEntries: [],
    });
  });

  it('covers every workspace dependency the desktop declares, at its published entry', () => {
    const desktopPkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8'));
    const workspaceDeps = Object.entries(desktopPkg.dependencies)
      .filter(([, spec]) => spec === 'workspace:*')
      .map(([name]) => name);
    expect(Object.keys(REQUIRED_WORKSPACE_ENTRIES).sort()).toEqual(workspaceDeps.sort());

    for (const [name, entry] of Object.entries(REQUIRED_WORKSPACE_ENTRIES)) {
      const dirName =
        name === '@inkeep/openknowledge' ? 'cli' : name.replace('@inkeep/openknowledge-', '');
      const pkg = JSON.parse(
        readFileSync(join(desktopRoot, '..', dirName, 'package.json'), 'utf8'),
      );
      const root = pkg.exports?.['.'] ?? pkg.exports;
      const published = typeof root === 'string' ? root : (root?.default ?? pkg.main);
      expect(published.replace(/^\.\//, ''), name).toBe(entry);
    }
  });
});
