import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function seedFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
