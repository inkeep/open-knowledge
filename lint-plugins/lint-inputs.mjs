import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TAG_SURFACE_FILENAME } from './no-comments/tag-scope.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const LINT_INPUTS = [
  'oxlint.config.ts',
  'tsconfig.json',
  'no-comments.config.jsonc',
  'PRECEDENTS.md',
  'lint-plugins',
  'test-support/test-only-source-file.mjs',
  TAG_SURFACE_FILENAME,
];

export function copyLintInputs(okRoot, sourceRoot = OK_ROOT) {
  for (const input of LINT_INPUTS) {
    if (input === TAG_SURFACE_FILENAME && !existsSync(join(sourceRoot, input))) continue;
    mkdirSync(dirname(join(okRoot, input)), { recursive: true });
    cpSync(join(sourceRoot, input), join(okRoot, input), { recursive: true });
  }
}
