import type { GitDetection } from '@inkeep/openknowledge-server';
import { describe, expect, test } from 'vitest';
import { makeGitCheck } from './git.ts';

const ctx = { cwd: '/tmp/git-check-test' };

function checkWith(detection: GitDetection) {
  return makeGitCheck({ detect: () => detection }).run(ctx);
}

describe('git check', () => {
  test('passes with summary including version, source, and resolved path', async () => {
    const result = await checkWith({
      ok: true,
      version: '2.42.0',
      resolvedPath: '/usr/bin/git',
      source: 'PATH',
    });
    expect(result).toEqual({
      name: 'git',
      status: 'pass',
      summary: 'git 2.42.0 (PATH — /usr/bin/git)',
    });
  });

  test('passes an older Git, naming the version it found, without a remediation', async () => {
    const result = await checkWith({
      ok: true,
      version: '2.20.0',
      resolvedPath: '/usr/local/bin/git',
      source: 'fallback',
    });
    expect(result).toEqual({
      name: 'git',
      status: 'pass',
      summary: 'git 2.20.0 (fallback — /usr/local/bin/git)',
    });
  });

  test('passes when no Git is found, saying so, with no install steps', async () => {
    const result = await checkWith({ ok: false, probe: { path: 'enoent', fallback: null } });
    expect(result).toEqual({
      name: 'git',
      status: 'pass',
      summary: 'git not found',
      detail: 'PATH: enoent; fallback: none',
    });
  });

  test.each([
    ['on PATH', { path: 'timeout', fallback: null }, 'PATH: timeout; fallback: none'],
    [
      'at a standard location',
      { path: 'enoent', fallback: 'timeout' },
      'PATH: enoent; fallback: timeout',
    ],
  ] as const)(
    'passes when the Git %s did not answer, saying so, with no install steps',
    async (_where, probe, detail) => {
      const result = await checkWith({ ok: false, probe });
      expect(result).toEqual({
        name: 'git',
        status: 'pass',
        summary: 'git probe timed out',
        detail,
      });
    },
  );

  test.each([
    [{ path: 'nonzero', fallback: null }, 'PATH: nonzero; fallback: none'],
    [{ path: 'spawn-failed', fallback: null }, 'PATH: spawn-failed; fallback: none'],
    [{ path: 'unparseable', fallback: null }, 'PATH: unparseable; fallback: none'],
    [{ path: 'enoent', fallback: 'nonzero' }, 'PATH: enoent; fallback: nonzero'],
  ] as const)(
    'passes when a Git was found but its probe %o failed, saying it is not usable rather than not found',
    async (probe, detail) => {
      const result = await checkWith({ ok: false, probe });
      expect(result).toEqual({
        name: 'git',
        status: 'pass',
        summary: 'git found but not usable',
        detail,
      });
    },
  );
});
