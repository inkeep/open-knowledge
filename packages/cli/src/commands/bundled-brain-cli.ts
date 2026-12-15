import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function brainCliEntryPath(mainCli: string | URL = import.meta.url): string {
  return fileURLToPath(new URL('../project/openknowledge.mjs', mainCli));
}

export function bundledBrainCli(mainCli: string | URL = import.meta.url): string | null {
  const path = brainCliEntryPath(mainCli);
  return existsSync(path) ? path : null;
}
