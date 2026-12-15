import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { isInScope } from '../scope.mjs';
import { suppressionDirectivesIn } from '../suppression-directives.mjs';

const UNUSED_DIRECTIVE = /Unused (?:oxlint|eslint)-disable directive/;

export function suppressionCensus({ repoRoot, rule, linted }) {
  const sanctionedDirective = new RegExp(
    String.raw`^\s*(?:[?:]\s+)?// oxlint-disable-next-line ok/${rule} -- \S.{20,}$`,
  );
  const oxlint = join(repoRoot, 'node_modules/.bin/oxlint');

  function directivesIn(text) {
    const lines = text.split('\n');
    return suppressionDirectivesIn(text, rule).map(({ line, text: directive, lineComment }) => ({
      line,
      text: directive,
      sanctioned: lineComment && sanctionedDirective.test(lines[line - 1]),
    }));
  }

  function scopedSources() {
    const listed = spawnSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'packages'],
      { cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
    );
    expect(listed.error).toBeUndefined();
    expect(listed.status).toBe(0);
    const linting = spawnSync(oxlint, ['-c', 'oxlint.config.ts', '--debug=files', 'packages'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(linting.error).toBeUndefined();
    expect(linting.status, linting.stderr).toBe(0);
    const lintedPaths = new Set(
      linting.stdout.split(/\r?\n/).map((path) => path.replaceAll('\\', '/')),
    );
    return listed.stdout
      .split('\0')
      .filter(
        (path) =>
          linted.test(path) &&
          lintedPaths.has(path) &&
          isInScope(rule, path) &&
          existsSync(join(repoRoot, path)),
      );
  }

  function ruleDirectives(sources) {
    return sources.flatMap((path) =>
      directivesIn(readFileSync(join(repoRoot, path), 'utf8')).map((found) => ({
        path,
        ...found,
      })),
    );
  }

  function unusedDirectives(files) {
    const result = spawnSync(
      oxlint,
      ['-c', 'oxlint.config.ts', '--report-unused-disable-directives', '-f', 'json', ...files],
      { cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    expect(result.error).toBeUndefined();
    expect(typeof result.status).toBe('number');
    const report = JSON.parse(result.stdout);
    expect(report.number_of_files).toBe(files.length);
    return report.diagnostics
      .filter((diagnostic) => UNUSED_DIRECTIVE.test(diagnostic.message ?? ''))
      .filter((diagnostic) => {
        const line = diagnostic.labels?.[0]?.span?.line;
        const text = readFileSync(join(repoRoot, diagnostic.filename), 'utf8').split('\n')[
          (line ?? 0) - 1
        ];
        return text?.includes(rule) ?? false;
      })
      .map((diagnostic) => `${diagnostic.filename}:${diagnostic.labels?.[0]?.span?.line}`);
  }

  return { directivesIn, scopedSources, ruleDirectives, unusedDirectives };
}
