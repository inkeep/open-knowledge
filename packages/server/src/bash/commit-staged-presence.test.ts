import { expect, test, vi } from 'vitest';
import { type BrainPermissionAccess, withBrainActionScope } from '../brain-action-authority.ts';
import { createDocExtensions } from '../doc-extensions.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from '../entry-actions.ts';
import { inertExecCommit, noPageReplay } from './commit-staged.test-helper.ts';
import {
  commitStagedChanges,
  type StagedCommitDeps,
  type StagedCommitRequest,
} from './commit-staged.ts';

const execAccess = (permissions: BrainPermissionAccess) =>
  declaredActionAccess(permissions, ENTRY_ACTIONS.execCommand);

const docExtensions = createDocExtensions();

function fixture(mutating = true) {
  const events: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('unexpected file operation');
  };
  const deps: StagedCommitDeps = {
    docExtensions,
    fileOps: { createDocument: unused, createFolder: unused, rename: unused, delete: unused },
    persistence: {
      replayStoredState: noPageReplay,
      commitStagedWrites: async () => {
        events.push('commit');
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    maxDocBytes: 512 * 1024,
    residents: { open: async () => undefined, unload: async () => {} },
    runExecCommit: inertExecCommit(),
  };
  const request: StagedCommitRequest = {
    command: 'mkdir folder',
    attribution: { actor: 'agent-test', session: 'session', summary: undefined },
    changes: {
      wrote: [],
      unchanged: [],
      documents: [],
      files: [],
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
      catalog: {
        deletedDocs: [],
        renamedDocs: [],
        deletedFolders: [],
        createdFolders: mutating ? ['folder'] : [],
        renamedFolders: [],
        renamedAssets: [],
        deletedAssets: [],
        createdAssets: [],
      },
    },
    actionAccess: execAccess({
      require: async (permission) => {
        events.push(permission);
        return {
          assertCurrent: () => {
            events.push('current');
          },
        };
      },
    }),
    onAuthorizedWrite: () => {
      events.push('presence');
    },
  };
  return { deps, request, events };
}

test('writing presence starts with fresh edit authority immediately before commit', async () => {
  const { deps, request, events } = fixture();
  await commitStagedChanges(deps, request);
  expect(events).toEqual(['can_edit', 'current', 'current', 'presence', 'commit']);
});

test('a denied Viewer never starts writing presence or commits', async () => {
  const { deps, request, events } = fixture();
  await expect(
    commitStagedChanges(deps, {
      ...request,
      actionAccess: execAccess({
        require: async () => {
          throw new Error('denied');
        },
      }),
    }),
  ).rejects.toThrow('denied');
  expect(events).toEqual([]);
});

test('authority invalidated while waiting for the catalog never starts presence', async () => {
  const { deps, request, events } = fixture();
  const assertCurrent = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error('stale');
    });
  await expect(
    commitStagedChanges(deps, {
      ...request,
      actionAccess: execAccess({ require: async () => ({ assertCurrent }) }),
    }),
  ).rejects.toThrow('stale');
  expect(events).toEqual([]);
});

test('a bound mutating commit without authority is refused before presence or the catalog turn', async () => {
  const { deps, request, events } = fixture();
  const { actionAccess, ...unauthorized } = request;
  await expect(
    withBrainActionScope(actionAccess, () =>
      commitStagedChanges(
        {
          ...deps,
          runExecCommit: (commit, catalog) => {
            events.push('catalog-turn');
            return deps.runExecCommit(commit, catalog);
          },
        },
        unauthorized,
      ),
    ),
  ).rejects.toThrow('missing action authority');
  expect(events).toEqual([]);
});

test('a bound read-only commit without authority still runs', async () => {
  const { deps, request, events } = fixture(false);
  const { actionAccess, ...unauthorized } = request;
  await withBrainActionScope(actionAccess, () => commitStagedChanges(deps, unauthorized));
  expect(events).toEqual(['commit']);
});

test('read-only commands never start writing presence or request edit authority', async () => {
  const { deps, request, events } = fixture(false);
  await commitStagedChanges(deps, request);
  expect(events).toEqual(['commit']);
});

test('a rejected catalog plan never starts writing presence', async () => {
  const { deps, request, events } = fixture();
  await commitStagedChanges(
    {
      ...deps,
      runExecCommit: (commit) => commit({ ok: false, reason: 'name-collision', subject: 'folder' }),
    },
    request,
  );
  expect(events).toEqual(['can_edit', 'current']);
});
