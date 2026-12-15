import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import type { BranchLock } from '../git-coverage/branch-lock.ts';
import type { GitBindingPolicy } from '../git-coverage/policy.ts';
import { createDaemonLogger } from '../logger.ts';
import type { BranchLockStore } from './branch-lock-store.ts';

const silent = createDaemonLogger('branch-lock-store-test', { level: 'silent' });
const identity = {
  serverUrl: 'https://cloud.test/projects/p1',
  workspaceId: 'p1',
  principalId: null,
};

function policy(revision: number, hasResolvedCommit = true): GitBindingPolicy {
  return {
    version: 1,
    revision,
    associations: [
      {
        id: 'assoc-1',
        coverageRoot: '',
        layout: 'main',
        worktreeRoot: '/repo',
        gitDir: '/repo/.git',
        commonDir: '/repo/.git',
        identity: {
          worktreeRoot: { dev: '1', ino: '2' },
          gitDir: { dev: '1', ino: '3' },
          commonDir: { dev: '1', ino: '3' },
        },
        branchRef: 'refs/heads/main',
        hasResolvedCommit,
      },
    ],
  };
}

function lockOf(revision: number, hasResolvedCommit = true, paused = false): BranchLock {
  return { policy: policy(revision, hasResolvedCommit), logMarks: {}, paused, pending: [] };
}

describe('BranchLockStore over real custody', () => {
  let dir: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-git-policy-')));
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function openStores(workspaceId = identity.workspaceId): {
    custody: CustodyStore;
    store: BranchLockStore;
  } {
    const custody = CustodyStore.open(join(dir, 'custody.db'), { logger: silent });
    open.push(custody);
    const safety = custody.safetyFor(workspaceId);
    if (safety.read() === null) safety.create({ ...identity, workspaceId });
    return { custody, store: custody.branchLockFor(workspaceId) };
  }

  function raw(): DatabaseSync {
    return new DatabaseSync(join(dir, 'custody.db'));
  }

  test('saving a lock keeps the binding coverage revision in step, and a save that leaves the stored policy alone never bumps it', () => {
    const { store } = openStores();
    expect(store.save(lockOf(1, false))).toBe(1);
    expect(store.read()).toEqual({ kind: 'lock', lock: lockOf(1, false), revision: 1 });
    expect(store.coverageRevision()).toBe(1);

    expect(store.save(lockOf(1, false, true))).toBe(1);
    expect(store.read()).toEqual({ kind: 'lock', lock: lockOf(1, false, true), revision: 1 });
    expect(store.coverageRevision()).toBe(1);

    expect(store.save(lockOf(2))).toBe(2);
    expect(store.coverageRevision()).toBe(2);

    expect(store.save(lockOf(2), { newRevision: true })).toBe(3);
    expect(store.coverageRevision()).toBe(3);
  });

  test('a save over a stored policy that cannot be parsed is a new revision', () => {
    const { store } = openStores();
    expect(store.save(lockOf(1))).toBe(1);
    const db = raw();
    try {
      db.exec(`UPDATE binding_git_policy SET policy_json = '{not json'`);
    } finally {
      db.close();
    }
    expect(store.save(lockOf(1))).toBe(2);
    expect(store.read()).toEqual({ kind: 'lock', lock: lockOf(1), revision: 2 });
  });

  test('locks are kept per workspace inside one custody database', () => {
    const { store: first } = openStores('p1');
    const { store: second } = openStores('p2');
    first.save(lockOf(3));
    expect(second.read()).toEqual({ kind: 'none' });
    expect(second.coverageRevision()).toBe(0);
  });

  test('a save without a binding safety record is refused and leaves no lock behind', () => {
    const custody = CustodyStore.open(join(dir, 'custody.db'), { logger: silent });
    open.push(custody);
    const store = custody.branchLockFor('orphan');
    expect(() => store.save(lockOf(1))).toThrow(/binding safety record is missing/);
    expect(store.read()).toEqual({ kind: 'none' });
  });

  test.each([
    ['malformed', `'{not json'`, 1, 1],
    ['malformed', `'{"version":1,"revision":1,"associations":[]}'`, 1, 1],
    [
      'unsupported',
      `'{"policy":{"version":2,"revision":1,"associations":[]},"logMarks":{},"paused":false,"pending":[]}'`,
      1,
      1,
    ],
    ['revision-mismatch', `'{"policy":null,"logMarks":{},"paused":false,"pending":[]}'`, 1, 4],
  ] as const)(
    'a stored lock that is %s reads as unreadable, never as no policy',
    (cause, json, revision, covered) => {
      const { store } = openStores();
      const db = raw();
      try {
        db.exec(
          `INSERT INTO binding_git_policy (workspace_id, policy_json, revision, updated_at)
         VALUES ('p1', ${json}, ${revision}, 1)`,
        );
        db.exec(`UPDATE binding_safety SET coverage_revision = ${covered}`);
      } finally {
        db.close();
      }
      expect(store.read()).toEqual({
        kind: 'unreadable',
        revision: Math.max(revision, covered),
        cause,
      });
    },
  );

  test('a coverage revision with its lock row gone reads as a missing lock', () => {
    const { store } = openStores();
    store.save(lockOf(1));
    store.save(lockOf(2));
    const db = raw();
    try {
      db.exec('DELETE FROM binding_git_policy');
    } finally {
      db.close();
    }
    expect(store.read()).toEqual({ kind: 'unreadable', revision: 2, cause: 'missing' });
  });
});
