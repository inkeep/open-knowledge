import { cpSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function createCliBundleLayout(root: string, brain: 'present' | 'missing') {
  const packageRoot = resolve(import.meta.dirname, '../..');
  const cli = join(root, 'cli');
  cpSync(join(packageRoot, 'dist'), join(cli, 'dist'), {
    recursive: true,
    filter: (source) => basename(source) !== 'public' && !source.endsWith('.map'),
  });
  if (brain === 'present')
    cpSync(join(packageRoot, 'project'), join(cli, 'project'), { recursive: true });
  return {
    launcher: join(cli, 'dist', 'cli.mjs'),
    brainEntry: join(cli, 'project', 'openknowledge.mjs'),
  };
}
