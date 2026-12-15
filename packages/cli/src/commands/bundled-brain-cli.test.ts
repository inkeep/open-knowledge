import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { bundledBrainCli } from './bundled-brain-cli.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cliFolder(): { readonly root: string; readonly mainCli: URL } {
  const root = mkdtempSync(join(tmpdir(), 'ok-bundled-brain-cli-'));
  roots.push(root);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'cli.mjs'), '');
  return { root, mainCli: pathToFileURL(join(root, 'dist', 'cli.mjs')) };
}

test('an app bundle that ships the brain command line beside the main one finds it', () => {
  const { root, mainCli } = cliFolder();
  mkdirSync(join(root, 'project'));
  writeFileSync(join(root, 'project', 'openknowledge.mjs'), '');
  expect(bundledBrainCli(mainCli)).toBe(join(root, 'project', 'openknowledge.mjs'));
});

test('a package without the brain command line finds none', () => {
  const { mainCli } = cliFolder();
  expect(bundledBrainCli(mainCli)).toBeNull();
});
