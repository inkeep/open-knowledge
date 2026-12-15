import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  holdCloudBuildNumber,
  pendingBump,
  readCloudAppVersion,
  readReleasedAppMajor,
  releasedAppMajor,
  resolveCloudAppVersion,
} from './resolve-cloud-app-version.mjs';

const RESOLVER = fileURLToPath(new URL('./resolve-cloud-app-version.mjs', import.meta.url));

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function changesetDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-cloud-version-changesets-'));
  scratch.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [file, type] of Object.entries(files))
    writeFileSync(
      join(dir, file),
      type === null
        ? '# Changesets\n'
        : `---\n'@inkeep/openknowledge': ${type}\n---\n\nA change.\n`,
    );
  return dir;
}

describe('resolveCloudAppVersion', () => {
  test('derives the same Cloud version from the same stable tags and run number', () => {
    const tags = [
      'a\trefs/tags/v0.86.2',
      'b\trefs/tags/v0.87.10-beta.1',
      'c\trefs/tags/v0.87.9',
      'd\trefs/tags/v0.87.10',
    ].join('\n');

    expect(resolveCloudAppVersion(tags, '4412')).toBe('0.87.11-cloud.14412');
    expect(resolveCloudAppVersion(tags, '4412')).toBe('0.87.11-cloud.14412');
  });

  test('numbers a build of the renamed workflow above the last build of the old one', () => {
    const tags = 'a\trefs/tags/v0.89.2';
    const lastBeforeRename = 9879;

    const firstAfterRename = resolveCloudAppVersion(tags, '108');

    expect(firstAfterRename).toBe('0.89.3-cloud.10108');
    expect(Number(firstAfterRename.split('-cloud.')[1])).toBeGreaterThan(lastBeforeRename);
  });

  test('a build carrying a pending minor changeset is numbered in the next minor, as its stable release will be', () => {
    const tags = 'a\trefs/tags/v0.89.21';
    expect(resolveCloudAppVersion(tags, '4412', 'minor')).toBe('0.90.0-cloud.14412');
    expect(resolveCloudAppVersion(tags, '4412', 'major')).toBe('1.0.0-cloud.14412');
    expect(resolveCloudAppVersion(tags, '4412', 'patch')).toBe('0.89.22-cloud.14412');
  });

  test('fails when there is no stable vX.Y.Z tag', () => {
    expect(() => resolveCloudAppVersion('a\trefs/tags/v0.87.10-beta.1', '4412')).toThrow(
      'The public mirror has no vX.Y.Z stable tag to number this Cloud build from.',
    );
  });

  test('fails when the workflow run number is invalid', () => {
    expect(() => resolveCloudAppVersion('a\trefs/tags/v0.87.10', 'not-a-run')).toThrow(
      "GITHUB_RUN_NUMBER must be a positive integer, got 'not-a-run'",
    );
    expect(() => resolveCloudAppVersion('a\trefs/tags/v0.87.10', '0')).toThrow(
      "GITHUB_RUN_NUMBER must be a positive integer, got '0'",
    );
  });

  test('an invalid resolver result stops the workflow output command', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ok-cloud-version-output-'));
    const outputPath = join(tempDir, 'github-output');
    try {
      const scriptPath = fileURLToPath(new URL('./resolve-cloud-app-version.mjs', import.meta.url));
      const result = spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          'version="$(node "$RESOLVER")"; echo "version=$version" >> "$GITHUB_OUTPUT"',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_OUTPUT: outputPath,
            GITHUB_RUN_NUMBER: '0',
            RESOLVER: scriptPath,
          },
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('GITHUB_RUN_NUMBER must be a positive integer');
      expect(existsSync(outputPath)).toBe(false);
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  });
});

describe('holdCloudBuildNumber', () => {
  test('two runs from the same stable release hold to one version', () => {
    const tags = 'a\trefs/tags/v0.87.10';
    const first = resolveCloudAppVersion(tags, '4412');
    const second = resolveCloudAppVersion(tags, '4413');

    expect(first).not.toBe(second);
    expect(holdCloudBuildNumber(first)).toBe('0.87.11-cloud.0');
    expect(holdCloudBuildNumber(second)).toBe('0.87.11-cloud.0');
  });

  test('a new stable release changes the held version', () => {
    const before = resolveCloudAppVersion('a\trefs/tags/v0.87.10', '4412');
    const after = resolveCloudAppVersion('a\trefs/tags/v0.87.10\nb\trefs/tags/v0.88.0', '4412');

    expect(holdCloudBuildNumber(after)).toBe('0.88.1-cloud.0');
    expect(holdCloudBuildNumber(after)).not.toBe(holdCloudBuildNumber(before));
  });

  test('refuses a version the resolver does not produce', () => {
    for (const version of [
      '0.87.11',
      '0.87.11-beta.1',
      '0.87.11-cloud.',
      'v0.87.11-cloud.14412',
      '',
    ])
      expect(() => holdCloudBuildNumber(version)).toThrow(
        `Expected a Cloud version such as 0.87.11-cloud.14412, got '${version}'`,
      );
  });

  test('the workflow entrypoint prints the held version, and fails on a malformed one', () => {
    const env = { PATH: process.env.PATH };
    const held = spawnSync('node', [RESOLVER, '--hold-build-number', '0.87.11-cloud.14412'], {
      encoding: 'utf8',
      env,
    });
    expect(held.status).toBe(0);
    expect(held.stdout).toBe('0.87.11-cloud.0\n');

    const malformed = spawnSync('node', [RESOLVER, '--hold-build-number', '0.87.11'], {
      encoding: 'utf8',
      env,
    });
    expect(malformed.status).toBe(1);
    expect(malformed.stdout).toBe('');
    expect(malformed.stderr).toContain(
      "::error::resolve-cloud-app-version: Expected a Cloud version such as 0.87.11-cloud.14412, got '0.87.11'",
    );
  });
});

describe('pendingBump', () => {
  test('is the largest bump among changesets the newest stable release does not carry', () => {
    const dir = changesetDir({ 'shipped.md': 'minor', 'fix.md': 'patch', 'README.md': null });
    writeFileSync(join(dir, 'config.json'), '{}\n');
    expect(pendingBump(dir, new Set(['shipped']))).toEqual({ type: 'patch', raisedBy: [] });
    expect(pendingBump(dir, new Set())).toEqual({ type: 'minor', raisedBy: ['shipped'] });
  });

  test('a private changeset, which never reaches a stable release, does not count', () => {
    const privateSuffix = '.private.md';
    const dir = changesetDir({ [`internal${privateSuffix}`]: 'minor' });
    expect(pendingBump(dir, new Set()).type).toBe('patch');
  });

  test('with no pending changeset the bump is a patch', () => {
    expect(pendingBump(changesetDir({}), new Set())).toEqual({ type: 'patch', raisedBy: [] });
  });
});

describe('readCloudAppVersion', () => {
  const answering = (stableTree) => (_command, args) => {
    if (args[0] === 'ls-remote')
      return { status: 0, stdout: 'a\trefs/tags/v0.89.21\n', stderr: '' };
    if (args.includes('ls-tree')) return { status: 0, stdout: stableTree, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };

  test('numbers the build in the next minor while a minor changeset the newest stable does not carry is pending', () => {
    const dir = changesetDir({ 'shipped.md': 'minor', 'breaks-v1.md': 'minor' });
    const spawnSyncImpl = vi.fn(answering('.changeset/shipped.md\n.changeset/README.md\n'));

    expect(readCloudAppVersion('4412', spawnSyncImpl, dir)).toBe('0.90.0-cloud.14412');
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining([
        'fetch',
        '--depth=1',
        '--filter=blob:none',
        '--stdin',
        'https://github.com/inkeep/openknowledge.git',
      ]),
      expect.objectContaining({
        timeout: 120_000,
        input: 'refs/tags/v0.89.21:refs/tags/v0.89.21\n',
      }),
    );
  });

  test('a changeset only an older stable release carries is released, not pending', () => {
    const dir = changesetDir({ 'old-break.md': 'minor', 'fix.md': 'patch', 'new-fix.md': 'patch' });
    const trees = {
      'v0.89.20': '.changeset/old-break.md\n',
      'v0.89.21': '.changeset/fix.md\n',
    };
    const spawnSyncImpl = (_command, args) => {
      if (args[0] === 'ls-remote')
        return { status: 0, stdout: 'a\trefs/tags/v0.89.20\nb\trefs/tags/v0.89.21\n', stderr: '' };
      if (args.includes('ls-tree'))
        return { status: 0, stdout: trees[args[args.indexOf('--name-only') + 1]], stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(readCloudAppVersion('4412', spawnSyncImpl, dir, () => {})).toBe('0.89.22-cloud.14412');
  });

  test('keeps the patch numbering once a stable release carries every pending minor', () => {
    const dir = changesetDir({ 'shipped.md': 'minor' });
    expect(readCloudAppVersion('4412', vi.fn(answering('.changeset/shipped.md\n')), dir)).toBe(
      '0.89.22-cloud.14412',
    );
  });

  describe('after a Cloud release is published', () => {
    const answeringTags = (listing, stableTree) => (_command, args) => {
      if (args[0] === 'ls-remote') return { status: 0, stdout: listing, stderr: '' };
      if (args.includes('ls-tree')) return { status: 0, stdout: stableTree, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const listing = (cloudTag) => `a\trefs/tags/v0.89.21\nb\trefs/tags/${cloudTag}\n`;

    test("a deploy while the new line's minor changeset is still pending stays on that line", () => {
      const dir = changesetDir({ 'first-break.md': 'minor', 'fix.md': 'patch' });
      const spawnSyncImpl = answeringTags(listing('v0.90.0-cloud.14000'), '');
      expect(readCloudAppVersion('4412', spawnSyncImpl, dir)).toBe('0.90.0-cloud.14412');
    });

    test('never numbers a build below the newest published Cloud line', () => {
      const dir = changesetDir({ 'fix.md': 'patch' });
      const spawnSyncImpl = answeringTags(listing('v0.90.0-cloud.14000'), '');
      expect(readCloudAppVersion('4412', spawnSyncImpl, dir)).toBe('0.90.0-cloud.14412');
    });

    test('follows a stable release that is ahead of the newest Cloud release', () => {
      const dir = changesetDir({ 'break.md': 'minor' });
      const spawnSyncImpl = answeringTags(
        'a\trefs/tags/v0.90.0\nb\trefs/tags/v0.89.22-cloud.14000\n',
        '',
      );
      expect(readCloudAppVersion('4412', spawnSyncImpl, dir)).toBe('0.91.0-cloud.14412');
    });
  });

  test('fails when the newest stable release cannot be read, instead of numbering without it', () => {
    const spawnSyncImpl = vi.fn((_command, args) => {
      if (args[0] === 'ls-remote')
        return { status: 0, stdout: 'a\trefs/tags/v0.89.21\n', stderr: '' };
      if (args.includes('fetch'))
        return { status: 128, stdout: '', stderr: 'fatal: unable to access' };
      return { status: 0, stdout: '', stderr: '' };
    });
    expect(() =>
      readCloudAppVersion('4412', spawnSyncImpl, changesetDir({ 'x.md': 'minor' }), () => {}),
    ).toThrow(
      'Could not read the changesets of the released versions: git fetch failed on all 2 attempts: exited 128: fatal: unable to access, then exited 128: fatal: unable to access',
    );
    expect(spawnSyncImpl.mock.calls.filter(([, args]) => args.includes('fetch'))).toHaveLength(2);
  });

  test('numbers the build when a dropped fetch of the released versions succeeds on its retry', () => {
    let fetches = 0;
    const spawnSyncImpl = (_command, args) => {
      if (args[0] === 'ls-remote')
        return { status: 0, stdout: 'a\trefs/tags/v0.89.21\n', stderr: '' };
      if (args.includes('fetch')) {
        fetches += 1;
        if (fetches === 1) return { status: 128, stdout: '', stderr: 'fatal: early EOF' };
      }
      if (args.includes('ls-tree')) return { status: 0, stdout: '.changeset/x.md\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const logged = [];
    expect(
      readCloudAppVersion('4412', spawnSyncImpl, changesetDir({ 'x.md': 'minor' }), (line) =>
        logged.push(line),
      ),
    ).toBe('0.89.22-cloud.14412');
    expect(fetches).toBe(2);
    expect(logged).toContain(
      'Retrying git fetch of the released versions: attempt 1 of 2 exited 128: fatal: early EOF',
    );
  });

  test('names the time limit of a fetch attempt that timed out, though a later attempt failed otherwise', () => {
    let fetches = 0;
    const spawnSyncImpl = (_command, args) => {
      if (args[0] === 'ls-remote')
        return { status: 0, stdout: 'a\trefs/tags/v0.89.21\n', stderr: '' };
      if (args.includes('fetch')) {
        fetches += 1;
        if (fetches === 1)
          return {
            status: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }),
          };
        return { status: 128, stdout: '', stderr: 'fatal: unable to access' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(() =>
      readCloudAppVersion('4412', spawnSyncImpl, changesetDir({ 'x.md': 'minor' }), () => {}),
    ).toThrow(
      'Could not read the changesets of the released versions: git fetch failed on all 2 attempts: timed out after 120 s, then exited 128: fatal: unable to access',
    );
  });

  test('bounds the public stable-tag lookup', () => {
    const spawnSyncImpl = vi.fn(() => ({
      status: 0,
      stdout: 'a\trefs/tags/v0.87.10\n',
      stderr: '',
    }));

    expect(readCloudAppVersion('4412', spawnSyncImpl, changesetDir({}))).toBe(
      '0.87.11-cloud.14412',
    );
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      'git',
      [
        'ls-remote',
        '--tags',
        '--refs',
        'https://github.com/inkeep/openknowledge.git',
        'refs/tags/v*',
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
  });
});

describe('releasedAppMajor', () => {
  test('is the major of the newest stable tag, ignoring betas and Cloud builds', () => {
    const tags = [
      'a\trefs/tags/v0.89.7',
      'b\trefs/tags/v1.0.0-beta.3',
      'c\trefs/tags/v1.0.1-cloud.14000',
      'd\trefs/tags/v0.9.0',
    ].join('\n');

    expect(releasedAppMajor(tags)).toEqual({ major: 0, tag: 'v0.89.7' });
    expect(releasedAppMajor(`${tags}\ne\trefs/tags/v1.0.0`)).toEqual({ major: 1, tag: 'v1.0.0' });
  });

  test('fails when there is no stable vX.Y.Z tag', () => {
    expect(() => releasedAppMajor('a\trefs/tags/v1.0.0-beta.1')).toThrow(
      'The public mirror has no vX.Y.Z stable tag to read the released app major from.',
    );
  });

  test('reads the same public stable tags the Cloud version is numbered from', () => {
    const spawnSyncImpl = vi.fn(() => ({ status: 0, stdout: 'a\trefs/tags/v1.2.3\n', stderr: '' }));

    expect(readReleasedAppMajor(spawnSyncImpl)).toEqual({ major: 1, tag: 'v1.2.3' });
    expect(spawnSyncImpl).toHaveBeenCalledWith(
      'git',
      [
        'ls-remote',
        '--tags',
        '--refs',
        'https://github.com/inkeep/openknowledge.git',
        'refs/tags/v*',
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
  });

  test('a failed tag listing fails instead of reading major 0', () => {
    const spawnSyncImpl = vi.fn(() => ({
      status: 128,
      stdout: '',
      stderr: 'fatal: unable to access',
    }));

    expect(() => readReleasedAppMajor(spawnSyncImpl)).toThrow(
      'Could not list public stable release tags: fatal: unable to access',
    );
  });
});
