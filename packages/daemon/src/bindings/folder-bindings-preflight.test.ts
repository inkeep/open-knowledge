import type {
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import { UnsupportedBrainFilesystemError } from '../folder-publication.ts';
import { makeHarness, PRINCIPAL_A, URL_A } from './folder-bindings-harness.test-helper.ts';
import type { FolderBranchDiscovery } from './folder-git-coverage.ts';

const NOTES = '/Users/me/Documents/Notes';

const PROPOSAL: CloudFolderBranchProposal = {
  confirmable: true,
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: NOTES,
      head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
      suggestedRef: 'refs/heads/work',
      chosenRef: null,
      selectableRefs: ['refs/heads/main', 'refs/heads/work'],
      omittedRefs: 0,
    },
  ],
  blockers: [],
};

const WORK: CloudFolderBranchSelection[] = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

const DISCOVERY: FolderBranchDiscovery = {
  proposal: PROPOSAL,
  unfinishedOperations: [],
  problems: () => [],
};

describe('checking a folder before any Cloud brain exists for it', () => {
  test('an empty folder passes, named by its real path', async () => {
    const h = makeHarness({ realpath: () => '/private/notes' });
    expect(await h.manager.preflightFolder(NOTES)).toEqual({
      ok: true,
      folder: '/private/notes',
      populated: false,
    });
  });

  test('a folder with files passes as populated', async () => {
    const h = makeHarness({ folderState: () => 'exists-nonempty' });
    expect(await h.manager.preflightFolder(NOTES)).toEqual({
      ok: true,
      folder: NOTES,
      populated: true,
    });
  });

  test('a relative path, a missing folder and a file are refused', async () => {
    const h = makeHarness();
    expect(await h.manager.preflightFolder('Documents/Notes')).toMatchObject({
      ok: false,
      reason: 'error',
    });
    const missing = makeHarness({ statKind: () => 'missing' });
    expect(await missing.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-missing',
    });
    const file = makeHarness({ statKind: () => 'other' });
    expect(await file.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'not-a-folder',
    });
  });

  test('a folder whose path cannot be inspected is refused as unreadable, not as missing', async () => {
    const denied = makeHarness({
      statKind: () => 'missing',
      realpath: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    expect(await denied.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'error',
      message: 'That folder could not be read (EACCES).',
    });
    const gone = makeHarness({
      statKind: () => 'missing',
      realpath: () => {
        throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      },
    });
    expect(await gone.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'folder-missing',
    });
  });

  test('a folder that cannot be read is refused', async () => {
    const h = makeHarness({ folderState: () => 'free' });
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject({ ok: false, reason: 'error' });
  });

  test('the home folder is refused as an unsafe location, the same way a bind refuses it', async () => {
    const h = makeHarness({ discoverBrainRoot: async () => 'home-directory' });
    const refusal = {
      ok: false,
      reason: 'unsafe-location',
      unsafeLocation: 'home-directory',
    };
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject(refusal);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES)).toMatchObject(refusal);
  });

  test('a folder inside another brain on this computer is refused', async () => {
    const h = makeHarness({ discoverBrainRoot: async () => 'inside-project' });
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'inside-project',
    });
  });

  test('a folder another Cloud brain already syncs, or one inside it, is refused', async () => {
    const h = makeHarness();
    h.bindings.push({ projectUrl: URL_A, folder: NOTES, principalId: PRINCIPAL_A });
    for (const folder of [NOTES, `${NOTES}/inner`])
      expect(await h.manager.preflightFolder(folder)).toEqual({
        ok: false,
        reason: 'already-bound',
        message: 'Another cloud brain already keeps a local folder there.',
      });
  });

  test('a folder another OpenKnowledge app on this computer already syncs, or one inside or around it, is refused before and at bind, naming that app and where it syncs', async () => {
    const asked: string[] = [];
    const h = makeHarness({
      realpath: (folder) => folder.replace('/typed/', '/Users/me/'),
      otherInstallSyncing: (folder) => {
        asked.push(folder);
        if (folder === NOTES)
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'same',
          };
        if (folder === `${NOTES}/inner`)
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'inside',
          };
        if (folder === '/Users/me/Documents')
          return {
            channel: 'stable',
            productLabel: 'OpenKnowledge (Stable)',
            folder: NOTES,
            projectUrl: 'https://cloud.example.com/brains/terminal-notes',
            relation: 'around',
          };
        return undefined;
      },
    });
    const refused = (synced: string) => ({
      ok: false,
      reason: 'already-bound',
      message: `OpenKnowledge (Stable) on this computer already syncs ${synced}, and one folder is synced by one OpenKnowledge app at a time. Ask the user to stop syncing it in OpenKnowledge (Stable) first, or choose another folder.`,
    });
    expect(await h.manager.preflightFolder('/typed/Documents/Notes')).toEqual(
      refused('this folder'),
    );
    expect(await h.manager.preflightFolder(`${NOTES}/inner`)).toEqual(
      refused(`${NOTES}, which holds this folder`),
    );
    expect(await h.manager.preflightFolder('/Users/me/Documents')).toEqual(
      refused(`${NOTES}, which is inside this folder`),
    );
    expect(asked[0]).toBe(NOTES);
    expect(
      await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: async () => true }),
    ).toMatchObject(refused('this folder'));
    expect(h.hosts).toHaveLength(0);
    expect(h.warnings).toContainEqual({
      context: { product: 'OpenKnowledge (Stable)', relation: 'around' },
      message: 'refused a folder another OpenKnowledge app on this computer syncs',
    });
    expect(await h.manager.preflightFolder('/Users/me/Elsewhere')).toMatchObject({ ok: true });
  });

  test('a filesystem folder sync cannot use is refused', async () => {
    const h = makeHarness({
      probeContentFolderPublication: async () => {
        throw new UnsupportedBrainFilesystemError(NOTES, NOTES, new Error('EPERM'));
      },
    });
    expect(await h.manager.preflightFolder(NOTES)).toMatchObject({
      ok: false,
      reason: 'unsupported-project-filesystem',
    });
  });
});

describe('answering a bind for the caller instead of asking the app', () => {
  test("the caller's upload answer is used and the app is not asked", async () => {
    const confirmSeedFolder = vi.fn(async () => false);
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
      confirmSeedFolder,
    });
    expect(
      await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: async () => true }),
    ).toEqual({ ok: true, folder: NOTES });
    expect(confirmSeedFolder).not.toHaveBeenCalled();
    expect(h.bindings.map((binding) => binding.folder)).toEqual([NOTES]);
  });

  test('a refused upload answer binds nothing', async () => {
    const h = makeHarness({
      folderState: () => 'exists-nonempty',
      hasCloudDocuments: async () => false,
    });
    const asked = vi.fn(async () => false);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES, { confirmSeedFolder: asked })).toEqual({
      ok: false,
      reason: 'cancelled',
      message: 'Folder upload was cancelled.',
    });
    expect(asked).toHaveBeenCalledWith({ projectUrl: URL_A, folder: NOTES, projectName: 'Notes' });
    expect(h.bindings).toEqual([]);
  });

  test("the caller's branch answer is used for a folder holding a Git repository", async () => {
    const chooseBranches = vi.fn(async () => null);
    const h = makeHarness({ discoverBranches: async () => DISCOVERY, chooseBranches });
    const answered = vi.fn(async () => WORK);
    expect(await h.manager.bind(URL_A, 'Notes', NOTES, { chooseBranches: answered })).toEqual({
      ok: true,
      folder: NOTES,
    });
    expect(answered).toHaveBeenCalledWith(expect.objectContaining({ proposal: PROPOSAL }));
    expect(chooseBranches).not.toHaveBeenCalled();
  });
});
