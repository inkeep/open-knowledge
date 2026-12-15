import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

export function stageSqlitePackage(source, destination) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (path) =>
      !['node_modules', 'build', 'deps', 'prebuilds', 'src'].includes(
        path.slice(source.length + 1).split(/[\\/]/)[0],
      ),
  });
}
