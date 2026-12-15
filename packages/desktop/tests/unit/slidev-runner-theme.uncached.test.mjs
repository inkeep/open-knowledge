import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { resolveOptions } from '../../../slidev-toolchain/payload.mjs';
import { slidevPackageRoot } from '../../../slidev-toolchain/runner/slidev-path.mjs';

const deckRoot = mkdtempSync(path.join(tmpdir(), 'ok-slidev-runner-theme-'));
const entry = path.join(deckRoot, 'deck.md');
writeFileSync(entry, '---\ntheme: default\n---\n# Theme root\n');
afterAll(() => rmSync(deckRoot, { recursive: true, force: true }));

test.each([
  {
    platform: 'win32',
    pathImpl: path.win32,
    packageJson:
      'C:\\Users\\ok\\AppData\\Local\\OpenKnowledge\\slidev\\tree\\node_modules\\@slidev\\theme-default\\package.json',
    themeRoot:
      'C:/Users/ok/AppData/Local/OpenKnowledge/slidev/tree/node_modules/@slidev/theme-default',
  },
  {
    platform: 'posix',
    pathImpl: path.posix,
    packageJson:
      '/home/ok/.local/share/open-knowledge/slidev/tree/node_modules/@slidev/theme-default/package.json',
    themeRoot:
      '/home/ok/.local/share/open-knowledge/slidev/tree/node_modules/@slidev/theme-default',
  },
])(
  'Slidev resolves the default theme the runner hands it to the payload theme directory on $platform',
  async ({ pathImpl, packageJson, themeRoot }) => {
    const theme = slidevPackageRoot(packageJson, pathImpl);
    await expect(
      resolveOptions({ entry, base: '/', theme, inspect: false }, 'dev'),
    ).resolves.toMatchObject({ themeRoots: [themeRoot] });
  },
);
