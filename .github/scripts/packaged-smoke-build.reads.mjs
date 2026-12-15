import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OK_ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
export const PROMOTION_WORKFLOW = '.github/workflows/select-beta-to-promote.yml';
const CONFIG = 'packages/desktop/playwright.packaged.config.ts';

export function packagedSmokeImports() {
  const files = new Set();
  const visited = new Set();
  const imported = new Set();
  const errors = [];
  const inTree = (file) => {
    if (file !== '..' && !file.startsWith('../') && !isAbsolute(file)) return true;
    errors.push(`The packaged smoke harness loads a source outside the checkout: ${file}`);
    return false;
  };
  const sourceOf = (file) => {
    if (!inTree(file)) return '';
    files.add(file);
    try {
      const actual = realpathSync(join(OK_ROOT, file));
      const target = relative(OK_ROOT, actual).split(sep).join('/');
      if (!inTree(target)) return '';
      files.add(target);
      return readFileSync(actual, 'utf8');
    } catch (error) {
      errors.push(error.message);
      return '';
    }
  };

  const subset = sourceOf(CONFIG).match(/\bPACKAGED_SMOKE_SUBSET\s*=\s*\[([^\]]*)\]/)?.[1] ?? '';
  const queue = [...subset.matchAll(/(['"])([^'"]+)\1/g)].map((match) =>
    posix.join('packages/desktop/tests/smoke', match[2]),
  );
  if (queue.length === 0) errors.push(`${CONFIG} lists no packaged smoke specs`);

  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = sourceOf(file);
    const loads = [
      ...[
        ...source.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+['"]([^'"]+)['"]/gms),
      ].map((m) => [Boolean(m[1]), m[2]]),
      ...[...source.matchAll(/^import\s+['"]([^'"]+)['"]/gm)].map((m) => [false, m[1]]),
    ];
    for (const match of source.matchAll(/\b(?:import|require)\s*\(\s*([^)]*?)\s*\)/g)) {
      const literal = match[1].match(/^(['"])([^'"`$]+)\1$/);
      if (literal) loads.push([false, literal[2]]);
      else errors.push(`${file} loads a computed specifier: ${match[0]}`);
    }
    for (const [typeOnly, specifier] of loads) {
      if (specifier.startsWith('.')) {
        const ref = posix.join(posix.dirname(file), specifier);
        if (!inTree(ref)) continue;
        const next = [ref, `${ref}.ts`, posix.join(ref, 'index.ts')].find(
          (candidate) => /\.[cm]?[jt]sx?$/.test(candidate) && existsSync(join(OK_ROOT, candidate)),
        );
        if (next) queue.push(next);
        else errors.push(`${file} imports unresolvable ${specifier}`);
      } else if (!typeOnly && specifier.startsWith('@inkeep/')) {
        imported.add(specifier.split('/').slice(0, 2).join('/'));
      }
    }
  }
  return { files: [...files], imported, errors };
}

export const ROUND_READS = {
  test: './packaged-smoke-build.test.mjs',
  reads:
    'the promotion build, workspace package manifests and sources reached from the packaged smoke subset',
  get include() {
    return [PROMOTION_WORKFLOW, 'packages/*/package.json', ...packagedSmokeImports().files];
  },
};
