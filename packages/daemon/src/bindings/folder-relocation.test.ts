import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import {
  encodeFsIdentity,
  probeFsIdentity,
  probeRootIdentity,
  statKeepsBirthTimesNow,
} from '../fs-identity.ts';
import { relocateFolderCustody, returnFolderCustody } from './folder-relocation.ts';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const WORKSPACE = 'ws-relocation';

let base: string;
let folder: string;
let moved: string;
let from: string;
let to: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-relocation-')));
  folder = join(base, 'Notes');
  moved = join(base, 'Notes-moved');
  from = join(base, 'state', 'at-notes');
  to = join(base, 'state', 'at-notes-moved');
  mkdirSync(folder);
  writeFileSync(join(folder, 'page.md'), '# Page\n');
  mkdirSync(from, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function recordFolder(earlierVersion = false): void {
  const probe = earlierVersion ? probeFsIdentity(folder) : probeRootIdentity(folder);
  if (probe.kind !== 'present') throw new Error('the fixture folder must exist');
  const custody = CustodyStore.open(join(from, 'custody.db'), { logger });
  try {
    const safety = custody.safetyFor(WORKSPACE);
    safety.create({
      serverUrl: 'https://cloud.example/brains/b',
      workspaceId: WORKSPACE,
      principalId: 'p',
    });
    safety.writeRoot(
      folder,
      encodeFsIdentity(
        earlierVersion ? { dev: probe.identity.dev, ino: probe.identity.ino } : probe.identity,
      ),
    );
    safety.putHold('root-missing', JSON.stringify({ cause: 'absent' }), 1);
    custody.startOriginalOperation({
      workspaceId: WORKSPACE,
      docId: 'page',
      accountId: 'account',
      bindingId: from,
      operationId: 'operation',
      incidentId: 'incident',
      origin: 'watcher',
      evidence: {
        ...unknownRecoveryEvidence(),
        local: { kind: 'present', digest: 'sha256', identity: 'inode-1' },
        build: 'build-1',
      },
      startedAtMs: 1000,
      deadlineAtMs: 901000,
      maxAttempts: 6,
    });
  } finally {
    custody.close();
  }
}

function recorded(stateDir: string, recoveryBindingIds: readonly string[] = []) {
  const custody = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
  try {
    const safety = custody.safetyFor(WORKSPACE);
    return {
      rootPath: safety.read()?.rootPath ?? null,
      holds: safety.holds().map((hold) => hold.kind),
      recovery: recoveryBindingIds.map(
        (bindingId) =>
          custody.recoverySubjectForFile({
            workspaceId: WORKSPACE,
            accountId: 'account',
            bindingId,
            fileIdentity: 'inode-1',
          })?.incidentId ?? null,
      ),
    };
  } finally {
    custody.close();
  }
}

test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
  'the sync state of a renamed folder moves with it, keeps its open recovery work and drops the missing-folder hold',
  () => {
    recordFolder();
    renameSync(folder, moved);

    expect(
      relocateFolderCustody({
        fromStateDir: from,
        toStateDir: to,
        workspaceId: WORKSPACE,
        folder: moved,
      }),
    ).toMatchObject({ kind: 'relocated', recorded: { path: folder } });

    expect(existsSync(from)).toBe(false);
    const after = recorded(to, [to, from]);
    expect(after.rootPath).toBe(moved);
    expect(after.holds).toEqual([]);
    expect(after.recovery).toEqual(['incident', null]);
    expect(readdirSync(moved)).toEqual(['page.md']);
  },
);

test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
  'sync state recorded under the earlier home is found and moved inside the renamed home',
  () => {
    from = join(base, '.openknowledge-cloud', 'state', 'at-notes');
    to = join(base, '.openknowledge-cloud', 'state', 'at-notes-moved');
    mkdirSync(from, { recursive: true });
    recordFolder();
    renameSync(folder, moved);
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
    try {
      expect(
        relocateFolderCustody({
          fromStateDir: join(base, '.open-knowledge-cloud', 'state', 'at-notes'),
          toStateDir: join(base, '.open-knowledge-cloud', 'state', 'at-notes-moved'),
          workspaceId: WORKSPACE,
          folder: moved,
        }),
      ).toMatchObject({ kind: 'relocated', recorded: { path: folder } });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(existsSync(from)).toBe(false);
    expect(recorded(to).rootPath).toBe(moved);
    expect(existsSync(join(base, '.open-knowledge-cloud'))).toBe(false);
  },
);

test('a copy of the folder is not the original: nothing moves and the sync state is unchanged', () => {
  recordFolder();
  const copy = join(base, 'Notes-copy');
  cpSync(folder, copy, { recursive: true });

  expect(
    relocateFolderCustody({
      fromStateDir: from,
      toStateDir: to,
      workspaceId: WORKSPACE,
      folder: copy,
    }),
  ).toEqual({ kind: 'not-original' });

  expect(existsSync(to)).toBe(false);
  const kept = recorded(from, [from]);
  expect(kept.rootPath).toBe(folder);
  expect(kept.holds).toEqual(['root-missing']);
  expect(kept.recovery).toEqual(['incident']);
});

test('sync state already kept for the new location is never replaced', () => {
  recordFolder();
  renameSync(folder, moved);
  mkdirSync(to);
  writeFileSync(join(to, 'custody.db'), 'kept');

  expect(
    relocateFolderCustody({
      fromStateDir: from,
      toStateDir: to,
      workspaceId: WORKSPACE,
      folder: moved,
    }),
  ).toEqual({ kind: 'target-occupied' });

  expect(readdirSync(to)).toEqual(['custody.db']);
  expect(recorded(from).rootPath).toBe(folder);
});

test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
  'sync state returned after a move that could not be saved is back where it was, as it was',
  () => {
    recordFolder();
    renameSync(folder, moved);
    const target = { fromStateDir: from, toStateDir: to, workspaceId: WORKSPACE, folder: moved };
    const moving = relocateFolderCustody(target);
    if (moving.kind !== 'relocated') throw new Error('the fixture folder must relocate');

    returnFolderCustody(target, moving.recorded);

    expect(existsSync(to)).toBe(false);
    const back = recorded(from, [from, to]);
    expect(back.rootPath).toBe(folder);
    expect(back.recovery).toEqual(['incident', null]);
  },
);

test('a folder an earlier version recorded without its creation time is not recognized after a move, and nothing moves', () => {
  recordFolder(true);
  renameSync(folder, moved);

  expect(
    relocateFolderCustody({
      fromStateDir: from,
      toStateDir: to,
      workspaceId: WORKSPACE,
      folder: moved,
    }),
  ).toEqual({ kind: 'not-original' });

  expect(existsSync(to)).toBe(false);
  expect(recorded(from, [from]).rootPath).toBe(folder);
});

test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
  'after a stop between recording the new place and moving the sync state, finding the folder back at its old place keys recovery work to the sync state again',
  () => {
    recordFolder();
    renameSync(folder, moved);
    const seen = probeRootIdentity(moved);
    if (seen.kind !== 'present') throw new Error('the moved fixture folder must exist');
    const custody = CustodyStore.open(join(from, 'custody.db'), { logger });
    try {
      custody.safetyFor(WORKSPACE).writeRoot(moved, encodeFsIdentity(seen.identity));
    } finally {
      custody.close();
    }
    const raw = new DatabaseSync(join(from, 'custody.db'));
    try {
      for (const table of ['recovery_episode', 'recovery_operation'])
        raw.prepare(`UPDATE ${table} SET binding_id = ?`).run(to);
    } finally {
      raw.close();
    }
    renameSync(moved, folder);

    expect(
      relocateFolderCustody({
        fromStateDir: from,
        toStateDir: from,
        workspaceId: WORKSPACE,
        folder,
      }),
    ).toMatchObject({ kind: 'relocated' });

    const after = recorded(from, [from, to]);
    expect(after.rootPath).toBe(folder);
    expect(after.recovery).toEqual(['incident', null]);
  },
);
