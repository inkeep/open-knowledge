import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyLintInputs } from './lint-inputs.mjs';


const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MONOREPO_ROOT = join(OK_ROOT, '..', '..');
const OK_PREFIX = join('public', 'openknowledge');

export function lintAtProductionPaths(
  fixtures,
  { monorepoFiles = [], monorepoFixtures = {}, lintInputs = {}, env = {} } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-production-path-lint-')));
  try {
    const okRoot = join(root, OK_PREFIX);
    copyLintInputs(okRoot);
    for (const file of monorepoFiles) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      cpSync(join(MONOREPO_ROOT, file), join(root, file));
    }
    for (const [file, source] of Object.entries(monorepoFixtures)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    for (const [file, source] of Object.entries(lintInputs)) {
      writeFileSync(join(okRoot, file), source);
    }
    symlinkSync(join(OK_ROOT, 'node_modules'), join(okRoot, 'node_modules'), 'dir');
    for (const [file, source] of Object.entries(fixtures)) {
      mkdirSync(dirname(join(okRoot, file)), { recursive: true });
      writeFileSync(join(okRoot, file), source);
    }
    const files = Object.keys(fixtures);
    const result = spawnSync(
      join(OK_ROOT, 'node_modules/.bin/oxlint'),
      ['-f', 'json', '--max-warnings', '0', ...files],
      {
        cwd: okRoot,
        encoding: 'utf8',
        env: { ...process.env, ...env },
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (result.error !== undefined || typeof result.status !== 'number') {
      throw new Error(
        `oxlint did not run over the planted files (${result.error?.message ?? `signal ${result.signal}`}).\n${result.stderr}`,
      );
    }
    let report;
    try {
      report = JSON.parse(result.stdout);
    } catch {
      throw new Error(
        `oxlint exited ${result.status} without a report, so its config did not load.\n${result.stderr}${result.stdout}`,
      );
    }
    return {
      status: result.status,
      linted: report.number_of_files,
      planted: files.length,
      fires: report.diagnostics
        .map((diagnostic) => {
          const span = diagnostic.labels?.[0]?.span;
          return {
            file: diagnostic.filename,
            line: span?.line,
            column: span?.column,
            code: diagnostic.code,
            message: `${diagnostic.message} ${diagnostic.help ?? ''}`.trim(),
          };
        })
        .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function scopedFilesMissing(files) {
  return files.filter((file) => !existsSync(join(OK_ROOT, file)));
}
