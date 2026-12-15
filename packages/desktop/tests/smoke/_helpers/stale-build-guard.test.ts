import { describe, expect, it } from 'vitest';
import {
  type BuildArtifactCheck,
  evaluateBuild,
  formatMissingArtifacts,
  formatStaleArtifacts,
  runBuildGuard,
} from './stale-build-guard.ts';

const MAIN: BuildArtifactCheck = {
  name: 'main',
  out: '/pkg/out/main/index.js',
  srcs: ['/pkg/src/main/index.ts'],
};

const CLI: BuildArtifactCheck = {
  name: '@inkeep/openknowledge CLI',
  out: '/pkg/../cli/dist/index.mjs',
  srcs: [],
};

describe('evaluateBuild — missing-artifact polarity', () => {
  it('reports a missing required artifact instead of silently passing', () => {
    const verdict = evaluateBuild({
      checks: [MAIN],
      exists: () => false,
      mtimeMs: () => 0,
      smokeEnabled: true,
      packagedOverride: undefined,
    });
    expect(verdict.missing).toEqual([{ name: 'main', out: '/pkg/out/main/index.js' }]);
  });

  it('reports a missing CLI build — the artifact that used to surface as a readiness timeout', () => {
    const verdict = evaluateBuild({
      checks: [MAIN, CLI],
      exists: (p) => p !== CLI.out,
      mtimeMs: () => 0,
      smokeEnabled: true,
      packagedOverride: undefined,
    });
    expect(verdict.missing).toEqual([{ name: CLI.name, out: CLI.out }]);
  });

  it('stays quiet when smoke is not enabled, so a non-smoke run still lists tests', () => {
    const verdict = evaluateBuild({
      checks: [MAIN],
      exists: () => false,
      mtimeMs: () => 0,
      smokeEnabled: false,
      packagedOverride: undefined,
    });
    expect(verdict.missing).toEqual([]);
  });

  it('stays quiet for unpackaged artifacts when a packaged app is under test', () => {
    const verdict = evaluateBuild({
      checks: [MAIN],
      exists: () => false,
      mtimeMs: () => 0,
      smokeEnabled: true,
      packagedOverride: '/Applications/OpenKnowledge.app',
    });
    expect(verdict.missing).toEqual([]);
  });
});

describe('evaluateBuild — staleness (preserved behaviour)', () => {
  it('flags a source newer than its build output', () => {
    const verdict = evaluateBuild({
      checks: [MAIN],
      exists: () => true,
      mtimeMs: (p) => (p === MAIN.out ? 100 : 200),
      smokeEnabled: true,
      packagedOverride: undefined,
    });
    expect(verdict.stale).toHaveLength(1);
    expect(verdict.stale[0]).toContain('is newer than');
  });

  it('passes a build newer than its sources', () => {
    const verdict = evaluateBuild({
      checks: [MAIN],
      exists: () => true,
      mtimeMs: (p) => (p === MAIN.out ? 300 : 200),
      smokeEnabled: true,
      packagedOverride: undefined,
    });
    expect(verdict.stale).toEqual([]);
  });
});

describe('runBuildGuard', () => {
  it('throws naming the missing artifact and the build command', () => {
    expect(() =>
      runBuildGuard({
        checks: [CLI],
        exists: () => false,
        mtimeMs: () => 0,
        smokeEnabled: true,
        packagedOverride: undefined,
      }),
    ).toThrow(/@inkeep\/openknowledge CLI/);
  });

  it('names the CLI build command only when the CLI artifact is the missing one', () => {
    expect(formatMissingArtifacts([{ name: CLI.name, out: CLI.out }])).toContain(
      'pnpm --filter @inkeep/openknowledge run build',
    );
    expect(formatMissingArtifacts([{ name: 'main', out: MAIN.out }])).not.toContain(
      'pnpm --filter @inkeep/openknowledge run build',
    );
  });

  it('prefers the missing-artifact error over the staleness error', () => {
    expect(() =>
      runBuildGuard({
        checks: [MAIN, CLI],
        exists: (p) => p !== CLI.out,
        mtimeMs: (p) => (p === MAIN.out ? 100 : 200),
        smokeEnabled: true,
        packagedOverride: undefined,
      }),
    ).toThrow(/Required desktop build artifact missing/);
  });

  it('reports the staleness error when nothing is missing', () => {
    expect(() =>
      runBuildGuard({
        checks: [MAIN],
        exists: () => true,
        mtimeMs: (p) => (p === MAIN.out ? 100 : 200),
        smokeEnabled: true,
        packagedOverride: undefined,
      }),
    ).toThrow(/Stale desktop build detected/);
  });

  it('names every stale source and the rebuild command', () => {
    const message = formatStaleArtifacts([`  main: ${MAIN.srcs[0]} is newer than ${MAIN.out}`]);
    expect(message).toContain(MAIN.srcs[0] ?? '');
    expect(message).toContain('pnpm run build:desktop');
  });
});

describe('the packaged escape hatch answers both branches the same way', () => {
  it('stays quiet on a stale unpackaged out/ when a packaged app is under test', () => {
    expect(
      evaluateBuild({
        checks: [MAIN],
        exists: () => true,
        mtimeMs: (p) => (p === MAIN.out ? 100 : 200),
        smokeEnabled: true,
        packagedOverride: '/Applications/OpenKnowledge.app',
      }),
    ).toEqual({ missing: [], stale: [] });
  });

  it('an explicit undefined override means not-packaged, whatever the ambient env says', () => {
    const previous = process.env.OK_DESKTOP_PACKAGED_APP;
    process.env.OK_DESKTOP_PACKAGED_APP = '/Applications/OpenKnowledge.app';
    try {
      expect(
        evaluateBuild({
          checks: [MAIN],
          exists: () => false,
          mtimeMs: () => 0,
          smokeEnabled: true,
          packagedOverride: undefined,
        }).missing,
      ).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.OK_DESKTOP_PACKAGED_APP;
      else process.env.OK_DESKTOP_PACKAGED_APP = previous;
    }
  });
});

describe('the real CHECKS list, not an injected one', () => {
  it('names the module entry the unpackaged utility process actually loads', () => {
    const verdict = evaluateBuild({
      exists: () => false,
      mtimeMs: () => 0,
      smokeEnabled: true,
      packagedOverride: undefined,
    });
    const cli = verdict.missing.find((m) => m.name.includes('CLI'));
    expect(cli?.out).toMatch(/cli[/\\]dist[/\\]index\.mjs$/);
    const cliExecutable = verdict.missing.find(
      (m) => m.name === '@inkeep/openknowledge CLI executable',
    );
    expect(cliExecutable?.out).toMatch(/cli[/\\]dist[/\\]cli\.mjs$/);
    expect(verdict.missing.map((m) => m.name)).toEqual([
      'main dispatcher',
      'uninstall result window',
      'app main',
      'preload',
      'renderer',
      'utility server entry',
      '@inkeep/openknowledge CLI',
      '@inkeep/openknowledge CLI executable',
    ]);
  });
});

it.each([
  ['src/main/entry.ts', ['main dispatcher']],
  ['src/main/index.ts', ['app main']],
  ['src/main/desktop-uninstall-result-window.ts', ['uninstall result window']],
  [
    'src/main/desktop-uninstall-result.ts',
    ['main dispatcher', 'app main', 'uninstall result window'],
  ],
  ['src/main/uninstall-window.ts', ['app main', 'uninstall result window']],
  ['src/main/desktop-uninstall-handoff.ts', ['app main']],
  ['cli/src/bin.ts', ['@inkeep/openknowledge CLI executable']],
  ['cli/src/cli.ts', ['@inkeep/openknowledge CLI executable']],
] as const)('guards the entry emitted for %s', (source, artifacts) => {
  const verdict = evaluateBuild({
    exists: () => true,
    mtimeMs: (path) => (path.replaceAll('\\', '/').endsWith(source) ? 200 : 100),
    smokeEnabled: true,
    packagedOverride: undefined,
  });
  for (const artifact of artifacts) {
    expect(verdict.stale.some((item) => item.includes(`${artifact}:`))).toBe(true);
  }
});
