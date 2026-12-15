import { realpathSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codePages } from '../src/lib/code-pages';

export default async function generateCodePages(): Promise<void> {
  for (const { file, content } of codePages()) {
    const page = join(import.meta.dirname, '../content', file);
    try {
      if ((await readFile(page, 'utf8')) === content) continue;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const draft = `${page}.${process.pid}.tmp`;
    await writeFile(draft, content);
    await rename(draft, page);
  }
}

const entry = process.argv[1];
if (entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  await generateCodePages();
}
