import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = fileURLToPath(new URL('../../', import.meta.url));

export function stageReleaseCli(root: string, version: string, layout: 'npm' | 'desktop') {
  mkdirSync(root, { recursive: true });
  const bundleDirs = layout === 'npm' ? ['dist', 'project'] : ['project'];
  for (const bundleDir of bundleDirs) {
    const source = join(cliRoot, bundleDir);
    cpSync(source, join(root, bundleDir), {
      recursive: true,
      filter: (path) => path === source || path.endsWith('.mjs'),
    });
  }
  copyFileSync(join(cliRoot, 'package.json'), join(root, 'package.json'));
  writeFileSync(join(root, 'release.json'), JSON.stringify({ version }));
}
