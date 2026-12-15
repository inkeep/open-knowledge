import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { brainRootFor } from './brain-root.ts';

afterEach(() => vi.unstubAllEnvs());

test('a Cloud folder set up without config.yml is its own recorded brain root', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-roots-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const folder = join(root, 'notes');
  mkdirSync(home);
  mkdirSync(folder);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  expect(brainRootFor(folder)).toBeUndefined();

  initContent(folder);

  expect(brainRootFor(folder)).toBe(folder);
});
