import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { productionShellLockPath } from '../stress/_helpers/production-shell-readiness.ts';
import { assertServesExpectedHost } from '../stress/_helpers/served-host.ts';

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function contentDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-served-host-')));
  scratchDirs.push(dir);
  const content = join(dir, 'content');
  mkdirSync(content);
  return content;
}

function writeLock(dir: string, text: string): string {
  const path = productionShellLockPath(dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const lockText = (capabilities: string[]) => JSON.stringify({ pid: 1, port: 1, capabilities });

function failureOf(env: Record<string, string>, dir: string): string | undefined {
  try {
    assertServesExpectedHost(env, dir);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe('the served-host check reads the server lock the worker server wrote', () => {
  test('a worker passes when the lock carries v1-brain-families', () => {
    const dir = contentDir();
    writeLock(dir, lockText(['v1-brain-families']));
    expect(failureOf({}, dir)).toBeUndefined();
  });

  test('a worker fails when the lock lacks the token, naming the host it expected and the one serving', () => {
    const dir = contentDir();
    const path = writeLock(dir, lockText([]));
    expect(failureOf({}, dir)).toBe(
      `this worker expected the store-backed host, but the server lock at ${path} says the node-server host is serving.`,
    );
  });

  test('a missing lock fails with its path and the read error', () => {
    const dir = contentDir();
    expect(failureOf({}, dir)).toContain(
      `this worker expected the store-backed host, but the server lock at ${productionShellLockPath(dir)} could not be read: reading it failed: ENOENT`,
    );
  });

  test('a malformed lock fails with its path and the parse error', () => {
    const dir = contentDir();
    const path = writeLock(dir, '{"capabilities": [');
    expect(failureOf({}, dir)).toContain(
      `the server lock at ${path} could not be read: it is not JSON: `,
    );
    writeLock(dir, JSON.stringify({ capabilities: 'v1-brain-families' }));
    expect(failureOf({}, dir)).toContain(
      `the server lock at ${path} could not be read: it carries no readable capability list`,
    );
  });

  test('OK_TEST_BRAIN_DIR moves the lock the check reads to the brain dir', () => {
    const dir = contentDir();
    const brain = contentDir();
    writeLock(dir, lockText(['v1-brain-families']));
    writeLock(brain, lockText([]));
    expect(failureOf({ OK_TEST_BRAIN_DIR: brain }, dir)).toContain(
      `the server lock at ${productionShellLockPath(brain)} says the node-server host`,
    );
    writeLock(brain, lockText(['v1-brain-families']));
    writeLock(dir, lockText([]));
    expect(failureOf({ OK_TEST_BRAIN_DIR: brain }, dir)).toBeUndefined();
  });

  test('an ephemeral single-file server is exempt, even with no lock', () => {
    const dir = contentDir();
    expect(failureOf({ OK_TEST_SINGLE_DOC_REL_PATH: 'doc.md' }, dir)).toBeUndefined();
  });
});
