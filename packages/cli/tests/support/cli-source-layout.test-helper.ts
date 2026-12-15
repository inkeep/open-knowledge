import { copyFileSync, cpSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function createCliSourceLayout(sandbox: string): string {
  const packageRoot = resolve(import.meta.dirname, '../..');
  const cli = join(sandbox, 'cli');
  const source = join(cli, 'src');
  mkdirSync(cli);
  cpSync(join(packageRoot, 'src'), source, { recursive: true });
  copyFileSync(join(packageRoot, 'package.json'), join(cli, 'package.json'));
  symlinkSync(join(packageRoot, 'node_modules'), join(cli, 'node_modules'), 'junction');
  symlinkSync(join(packageRoot, '..', 'core'), join(sandbox, 'core'), 'junction');
  mkdirSync(join(source, 'dist'));
  symlinkSync(join(source, 'bin.ts'), join(source, 'dist', 'cli.mjs'), 'file');
  return source;
}
