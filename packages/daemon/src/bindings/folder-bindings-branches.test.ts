import type {
  CloudFolderBranchProblem,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import type { ImportStamp } from '../index.ts';
import { type AssetHandoffRecords, createAssetHandoffQueue } from './asset-handoffs.ts';
import type { RetiredCloudFolderBinding } from './binding-retirement.ts';
import type { CloudCredential } from './credential.ts';
import {
  type CloudFolderBinding,
  createFolderBindingManager,
  type FolderBindingManagerDeps,
} from './folder-bindings.ts';
import type { FolderBranchDiscovery } from './folder-git-coverage.ts';
import type { FolderHostIncomingMessage, FolderHostOutgoingMessage } from './folder-host.ts';
import { type StagingRoot, stagingRootFor } from './staging-roots.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'principal-a';
const NOTES = '/Users/me/Documents/Notes';
const OTHER = '/Users/me/Documents/Other';
const REVISION = 'c'.repeat(64);
const SESSION: CloudCredential = {
  mode: 'session',
  cookieName: 'ok_session',
  token: 'tok',
  expiresAt: 0,
};

type HostCommand = Extract<FolderHostIncomingMessage, { type: 'command' }>;

class FakeHost {
  readonly received: FolderHostIncomingMessage[] = [];
  #onMessage: ((message: unknown) => void) | null = null;
  #onExit: ((code: number | null) => void) | null = null;

  postMessage(message: FolderHostIncomingMessage): void {
    this.received.push(message);
  }

  on(event: 'message' | 'exit', cb: (arg: never) => void): void {
    if (event === 'message') this.#onMessage = cb as (message: unknown) => void;
    else this.#onExit = cb as unknown as (code: number | null) => void;
  }

  kill(): boolean {
    this.#onExit?.(0);
    return true;
  }

  send(message: FolderHostOutgoingMessage): void {
    this.#onMessage?.(message);
  }

  commands(kind: HostCommand['command']['kind']): HostCommand[] {
    return this.received.filter(
      (message): message is HostCommand =>
        message.type === 'command' && message.command.kind === kind,
    );
  }

  answer(command: HostCommand, result: unknown): void {
    this.send({ type: 'command-result', id: command.id, ok: true, result });
  }
}

function status(generation: number, holds: CloudFolderSafety['holds'] = []): CloudFolderSafety {
  return { bindingId: 'binding-1', generation, phase: 'paused', holds, rescanRequired: false };
}

const SELECTION_HOLD = {
  kind: 'branch-selection-required',
  since: 1,
  detail: { source: 'git-coverage' },
};

function repo(coverageRoot: string, worktreeRoot: string) {
  return {
    coverageRoot,
    relation: coverageRoot === '' ? ('root' as const) : ('child' as const),
    layout: 'main' as const,
    worktreeRoot,
    head: { kind: 'branch' as const, ref: 'refs/heads/work', resolved: true },
    suggestedRef: 'refs/heads/work',
    chosenRef: null,
    selectableRefs: ['refs/heads/main', 'refs/heads/work'],
    omittedRefs: 0,
  };
}

const PLAIN: CloudFolderBranchProposal = { confirmable: true, repositories: [], blockers: [] };

function gitProposal(folder: string): CloudFolderBranchProposal {
  return { confirmable: true, repositories: [repo('', folder)], blockers: [] };
}

const BLOCKED: CloudFolderBranchProposal = {
  confirmable: false,
  repositories: [repo('', NOTES)],
  blockers: [{ kind: 'submodule', path: 'vendor/lib', containsRoot: false, state: 'initialized' }],
};

const WORK: CloudFolderBranchSelection[] = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

function discoveryOf(proposal: CloudFolderBranchProposal): FolderBranchDiscovery {
  return {
    proposal,
    unfinishedOperations: [],
    problems: (selections): CloudFolderBranchProblem[] =>
      proposal.repositories.flatMap((repository): CloudFolderBranchProblem[] => {
        const chosen = selections.find((s) => s.coverageRoot === repository.coverageRoot);
        if (chosen === undefined)
          return [
            { kind: 'missing-selection', coverageRoot: repository.coverageRoot, branchRef: null },
          ];
        return repository.selectableRefs.includes(chosen.branchRef)
          ? []
          : [
              {
                kind: 'ref-not-found',
                coverageRoot: repository.coverageRoot,
                branchRef: chosen.branchRef,
              },
            ];
      }),
  };
}

function rawReport(folders: readonly string[], generation = 4) {
  return {
    ok: true,
    status: status(generation, [SELECTION_HOLD]),
    report: {
      coverageRevision: REVISION,
      policyRevision: 0,
      policyState: 'none',
      policy: null,
      discovery: {
        rootPath: NOTES,
        complete: true,
        issues: [],
        associations: [],
        submodules: [],
        excludedDirectories: [],
      },
      proposal: {
        confirmable: true,
        associations: folders.map((worktreeRoot, index) => ({
          coverageRoot: index === 0 ? '' : `child-${index}`,
          relation: index === 0 ? 'root' : 'child',
          layout: 'main',
          worktreeRoot,
          head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
          suggestedRef: 'refs/heads/work',
          selectableRefs: ['refs/heads/main', 'refs/heads/work'],
        })),
        blockers: [],
      },
      eligibility: { kind: 'held', reasons: [], associations: [] },
    },
  };
}

interface Harness {
  readonly deps: FolderBindingManagerDeps;
  readonly manager: ReturnType<typeof createFolderBindingManager>;
  readonly hosts: FakeHost[];
  readonly bindings: CloudFolderBinding[];
  readonly retired: RetiredCloudFolderBinding[];
  readonly warnings: string[];
  readonly asked: { folder: string; proposal: CloudFolderBranchProposal }[];
  readonly picks: (string | null)[];
  readonly folder: { existing: boolean };
}

function makeHarness(
  options: {
    readonly proposals?: Readonly<Record<string, CloudFolderBranchProposal>>;
    readonly answer?: () => readonly CloudFolderBranchSelection[] | null;
    readonly overrides?: Partial<FolderBindingManagerDeps>;
  } = {},
): Harness {
  const hosts: FakeHost[] = [];
  const bindings: CloudFolderBinding[] = [];
  const retired: RetiredCloudFolderBinding[] = [];
  const warnings: string[] = [];
  const asked: { folder: string; proposal: CloudFolderBranchProposal }[] = [];
  const picks: (string | null)[] = [];
  const folder = { existing: false };
  const recordedRoots: StagingRoot[] = [];
  const createdDirs = new Set<string>();
  let handoffs: AssetHandoffRecords = {};
  let clock = 1000;
  const deps: FolderBindingManagerDeps = {
    promptFolder: async () => picks.shift() ?? NOTES,
    folderState: () => (folder.existing ? 'exists-nonempty' : 'exists-empty'),
    discoverBrainRoot: async () => 'outside-project',
    realpath: (folder) => folder,
    probeContentFolderPublication: async () => {},
    mkdir: (path) => {
      createdDirs.add(path);
    },
    statKind: () => 'directory',
    custodyState: async (_brainUrl, chosen) =>
      folder.existing || createdDirs.has(`/state/${encodeURIComponent(chosen)}`)
        ? 'present'
        : 'absent',
    confirmSeedFolder: async () => true,
    hasCloudDocuments: async () => true,
    forkHost: () => {
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
    hostEntry: '/app/folder-host.js',
    stateDirFor: async (_brainUrl, folder) => `/state/${encodeURIComponent(folder)}`,
    brainIdFor: () => 'ws-1',
    currentCredential: () => SESSION,
    currentPrincipal: () => PRINCIPAL,
    signInWithoutWindow: async () => 'unreachable',
    reportCredentialRejected: () => {},
    onAuthState: () => () => {},
    onNetworkUp: () => () => {},
    openPath: async () => '',
    loadBindings: () => bindings,
    persistBinding: (binding) => {
      const kept = bindings.filter(
        (b) =>
          b.folder !== binding.folder &&
          (b.projectUrl !== binding.projectUrl || b.principalId !== binding.principalId),
      );
      bindings.splice(0, bindings.length, ...kept, { ...binding });
    },
    forgetBinding: (brainUrl, folder) => {
      const kept = bindings.filter((b) => b.projectUrl !== brainUrl || b.folder !== folder);
      bindings.splice(0, bindings.length, ...kept);
    },
    persistUndrained: () => {},
    defaultFolderParent: () => '/Users/me/Documents',
    stagingRoots: {
      locate: (brainUrl, principalId) => stagingRootFor('/staging', brainUrl, principalId),
      record: (root) => {
        recordedRoots.push(root);
      },
      recorded: (root) => recordedRoots.some((kept) => kept.root === root.root),
      forget: () => {},
      list: () => recordedRoots,
    },
    handoffs: createAssetHandoffQueue({
      load: () => handoffs,
      save: (next) => {
        handoffs = next;
      },
      logger: { warn: () => {} },
    }),
    now: () => {
      clock += 1;
      return clock;
    },
    logger: {
      info: () => {},
      warn: (_context, message) => warnings.push(message),
      error: () => {},
    },
    shutdownTimeoutMs: 1,
    retiredBindings: {
      list: () => retired,
      retire: (record) => {
        const kept = retired.filter((entry) => entry.stateDir !== record.stateDir);
        retired.splice(0, retired.length, ...kept, record);
      },
      forget: (brainUrl, stateDir) => {
        const kept = retired.filter(
          (entry) => entry.projectUrl !== brainUrl || entry.stateDir !== stateDir,
        );
        retired.splice(0, retired.length, ...kept);
      },
    },
    disableCustody: async () => 'held',
    reenableCustody: async () => 'not-held',
    discoverBranches: async (folder) => discoveryOf(options.proposals?.[folder] ?? PLAIN),
    chooseBranches: async (input) => {
      asked.push({ folder: input.folder, proposal: input.proposal });
      return options.answer?.() ?? null;
    },
    ...options.overrides,
  };
  const manager = createFolderBindingManager(deps);
  return { deps, manager, hosts, bindings, retired, warnings, asked, picks, folder };
}

function hostAt(h: Harness, index: number): FakeHost {
  const host = h.hosts[index];
  if (host === undefined) throw new Error(`no host ${index} was forked`);
  return host;
}

function settle(host: FakeHost): void {
  host.send({ type: 'ready' });
  host.send({ type: 'event', event: { kind: 'server-index', total: 1 } });
}

async function nextCommand(host: FakeHost, kind: HostCommand['command']['kind'], count: number) {
  return vi.waitFor(() => {
    const sent = host.commands(kind);
    if (sent.length < count) throw new Error(`waiting for ${kind} #${count}`);
    const command = sent[count - 1];
    if (command === undefined) throw new Error(`no ${kind}`);
    return command;
  });
}

async function boundPlain(h: Harness): Promise<FakeHost> {
  expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
  const host = hostAt(h, 0);
  settle(host);
  return host;
}

describe('Git coverage commands relayed by the binding manager', () => {
  test('git-coverage reaches the folder host and comes back as the view, adopting its status', async () => {
    const h = makeHarness();
    const host = await boundPlain(h);

    const read = h.manager.gitCoverage(URL_A);
    const command = await nextCommand(host, 'git-coverage', 1);
    expect(command.command).toEqual({ kind: 'git-coverage' });
    host.answer(command, rawReport([NOTES], 6));

    await expect(read).resolves.toMatchObject({
      ok: true,
      status: { generation: 6, holds: [SELECTION_HOLD] },
      coverage: {
        coverageRevision: REVISION,
        repositories: [{ coverageRoot: '', worktreeRoot: NOTES, suggestedRef: 'refs/heads/work' }],
      },
    });
    expect(h.manager.getState(URL_A)?.safety?.generation).toBe(6);
  });

  test('an unbound or malformed brain is refused without reaching the folder host', async () => {
    const h = makeHarness();
    const host = await boundPlain(h);
    const before = host.received.length;

    await expect(
      h.manager.gitCoverage('https://cloud.example/projects/unbound'),
    ).resolves.toMatchObject({ ok: false, reason: 'not-bound', status: null });
    await expect(h.manager.gitCoverage('')).resolves.toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(host.received.length).toBe(before);

    void h.manager.gitCoverage(URL_A);
    await nextCommand(host, 'git-coverage', 1);
  });

  test('a confirmation forwards the binding, generation, revision and selections, and a malformed one never posts', async () => {
    const h = makeHarness();
    const host = await boundPlain(h);
    const before = host.received.length;

    await expect(
      h.manager.confirmGitCoverage(URL_A, {
        bindingId: 'binding-1',
        generation: -1,
        coverageRevision: REVISION,
        selections: WORK,
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid-request', problems: [] });
    expect(host.received.length).toBe(before);

    const confirmed = h.manager.confirmGitCoverage(URL_A, {
      bindingId: 'binding-1',
      generation: 4,
      coverageRevision: REVISION,
      selections: WORK,
    });
    const command = await nextCommand(host, 'confirm-git-coverage', 1);
    expect(command.command).toEqual({
      kind: 'confirm-git-coverage',
      bindingId: 'binding-1',
      expectedGeneration: 4,
      coverageRevision: REVISION,
      selections: WORK,
    });
    host.answer(command, { ok: true, status: status(5), policyRevision: 1 });
    await expect(confirmed).resolves.toEqual({ ok: true, status: status(5), policyRevision: 1 });
  });
});

describe('choosing branches between choosing and committing a folder', () => {
  test('a plain folder binds without a branch question', async () => {
    const h = makeHarness();
    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
    expect(h.asked).toEqual([]);
    expect(h.bindings).toHaveLength(1);
  });

  test('a Git folder whose question is cancelled binds nothing and starts nothing', async () => {
    const h = makeHarness({ proposals: { [NOTES]: gitProposal(NOTES) } });

    expect(await h.manager.bind(URL_A, 'Notes')).toMatchObject({ ok: false, reason: 'cancelled' });

    expect(h.asked).toEqual([{ folder: NOTES, proposal: gitProposal(NOTES) }]);
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toEqual([]);
  });

  test('a folder that cannot be synced as it is explains itself and is refused', async () => {
    const h = makeHarness({ proposals: { [NOTES]: BLOCKED }, answer: () => WORK });

    expect(await h.manager.bind(URL_A, 'Notes')).toMatchObject({
      ok: false,
      reason: 'branches-blocked',
    });

    expect(h.asked).toEqual([{ folder: NOTES, proposal: BLOCKED }]);
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toEqual([]);
  });

  test('an answer that no longer matches the repositories is refused before anything binds', async () => {
    const h = makeHarness({
      proposals: { [NOTES]: gitProposal(NOTES) },
      answer: () => [{ coverageRoot: '', branchRef: 'refs/heads/gone' }],
    });

    expect(await h.manager.bind(URL_A, 'Notes')).toMatchObject({
      ok: false,
      reason: 'branch-selection-stale',
    });
    expect(h.bindings).toEqual([]);
    expect(h.hosts).toEqual([]);
  });

  test('chosen branches bind the folder and are confirmed with the folder host once it answers, retrying a stale generation', async () => {
    const h = makeHarness({ proposals: { [NOTES]: gitProposal(NOTES) }, answer: () => WORK });

    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: NOTES, principalId: PRINCIPAL }]);
    const host = hostAt(h, 0);
    expect(host.commands('git-coverage')).toEqual([]);
    settle(host);

    host.answer(await nextCommand(host, 'git-coverage', 1), rawReport([NOTES], 4));
    const first = await nextCommand(host, 'confirm-git-coverage', 1);
    expect(first.command).toEqual({
      kind: 'confirm-git-coverage',
      bindingId: 'binding-1',
      expectedGeneration: 4,
      coverageRevision: REVISION,
      selections: WORK,
    });
    host.answer(first, {
      ok: false,
      reason: 'stale',
      message: 'the folder sync state changed since it was shown; review it again',
      status: status(5, [SELECTION_HOLD]),
    });

    host.answer(await nextCommand(host, 'git-coverage', 2), rawReport([NOTES], 6));
    const second = await nextCommand(host, 'confirm-git-coverage', 2);
    expect(second.command).toMatchObject({ expectedGeneration: 6, selections: WORK });
    host.answer(second, { ok: true, status: status(7), policyRevision: 1 });
    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.safety?.generation).toBe(7));
  });

  test('a folder host that sees a repository the person never saw is left to lock its checked-out branches on its own', async () => {
    const h = makeHarness({ proposals: { [NOTES]: gitProposal(NOTES) }, answer: () => WORK });
    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
    const host = hostAt(h, 0);
    settle(host);

    host.answer(await nextCommand(host, 'git-coverage', 1), rawReport([NOTES, `${NOTES}/extra`]));

    await vi.waitFor(() =>
      expect(h.warnings).toContain(
        'the Git repositories changed after the branches were shown; folder sync locks the checked-out branches on its own',
      ),
    );
    expect(host.commands('confirm-git-coverage')).toEqual([]);
  });

  test('a folder host that already locked the checked-out branch needs no confirmation', async () => {
    const h = makeHarness({ proposals: { [NOTES]: gitProposal(NOTES) }, answer: () => WORK });
    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
    const host = hostAt(h, 0);
    settle(host);

    const locked = rawReport([NOTES]);
    host.answer(await nextCommand(host, 'git-coverage', 1), {
      ...locked,
      status: status(4),
      report: {
        ...locked.report,
        policyState: 'confirmed',
        eligibility: { kind: 'eligible', associations: [] },
      },
    });

    await vi.waitFor(() => expect(h.manager.getState(URL_A)?.safety?.generation).toBe(4));
    expect(host.commands('confirm-git-coverage')).toEqual([]);
  });

  test('a Git folder on a detached HEAD binds without a branch question and starts paused', async () => {
    const detached: CloudFolderBranchProposal = {
      confirmable: true,
      repositories: [
        {
          ...repo('', NOTES),
          head: { kind: 'detached' },
          suggestedRef: null,
          selectableRefs: [],
        },
      ],
      blockers: [{ kind: 'detached', coverageRoot: '' }],
    };
    const h = makeHarness({ proposals: { [NOTES]: detached }, answer: () => WORK });

    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });

    expect(h.asked).toEqual([]);
    expect(h.bindings).toHaveLength(1);
    const host = hostAt(h, 0);
    settle(host);
    expect(host.commands('confirm-git-coverage')).toEqual([]);
  });

  test('cancelling the branch question while changing folders leaves the current folder syncing and not retired', async () => {
    const h = makeHarness({ proposals: { [OTHER]: gitProposal(OTHER) } });
    const host = await boundPlain(h);
    h.picks.push(OTHER);

    expect(await h.manager.change(URL_A, 'Notes')).toMatchObject({
      ok: false,
      reason: 'cancelled',
    });

    expect(h.asked).toEqual([{ folder: OTHER, proposal: gitProposal(OTHER) }]);
    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: NOTES, principalId: PRINCIPAL }]);
    expect(h.retired).toEqual([]);
    expect(host.received.some((m) => m.type === 'shutdown')).toBe(false);
    expect(host.commands('disable-binding')).toEqual([]);
  });

  test('confirming the branch question while changing folders retires the old folder and binds the new one', async () => {
    const h = makeHarness({ proposals: { [OTHER]: gitProposal(OTHER) }, answer: () => WORK });
    await boundPlain(h);
    h.picks.push(OTHER);

    expect(await h.manager.change(URL_A, 'Notes')).toEqual({ ok: true, folder: OTHER });

    expect(h.bindings).toEqual([{ projectUrl: URL_A, folder: OTHER, principalId: PRINCIPAL }]);
    expect(h.retired).toMatchObject([{ folder: NOTES, cause: 'changed-folder' }]);
  });

  test('adding a turned-off folder again skips the branch question it was asked the first time', async () => {
    const h = makeHarness({ proposals: { [NOTES]: gitProposal(NOTES) }, answer: () => WORK });
    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
    expect(h.asked).toHaveLength(1);
    await h.manager.unbind(URL_A);
    expect(h.retired).toHaveLength(1);
    h.folder.existing = true;

    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });

    expect(h.asked).toHaveLength(1);
    expect(h.retired).toEqual([]);
  });
});

describe('branches chosen in the Sync to cloud review', () => {
  const PREPARED = '/Users/me/Projects/Converted';

  function preparedHarness(proposal: CloudFolderBranchProposal) {
    const stamp: ImportStamp = {
      version: 1,
      attemptId: 'attempt-1',
      workspaceId: 'ws-1',
      folder: PREPARED,
      seededAt: '2026-10-01T00:00:00.000Z',
      documents: 1,
      assets: 0,
    };
    return makeHarness({
      proposals: { [PREPARED]: proposal },
      overrides: {
        folderState: () => 'exists-nonempty',
        discoverBrainRoot: async () => 'project-root',
        custodyState: async () => 'present',
        readImportStamp: async () => stamp,
      },
    });
  }

  test('matching branches are confirmed once the folder host answers, without asking again', async () => {
    const h = preparedHarness(gitProposal(PREPARED));

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
        attemptId: 'attempt-1',
        branches: WORK,
      }),
    ).toEqual({ ok: true, folder: PREPARED });
    const host = hostAt(h, 0);
    settle(host);

    host.answer(await nextCommand(host, 'git-coverage', 1), rawReport([PREPARED]));
    const confirm = await nextCommand(host, 'confirm-git-coverage', 1);
    expect(confirm.command).toMatchObject({ selections: WORK, coverageRevision: REVISION });
    expect(h.asked).toEqual([]);
  });

  test('branches that no longer match start the folder locking its checked-out branches on its own, confirming nothing', async () => {
    const h = preparedHarness(gitProposal(PREPARED));

    expect(
      await h.manager.bindPrepared(URL_A, 'Converted', PREPARED, {
        attemptId: 'attempt-1',
        branches: [{ coverageRoot: '', branchRef: 'refs/heads/gone' }],
      }),
    ).toEqual({ ok: true, folder: PREPARED });
    expect(h.warnings).toContain(
      'the branches shown for a converted folder no longer match its Git repositories; folder sync locks the checked-out branches on its own',
    );
    const host = hostAt(h, 0);
    settle(host);

    const read = h.manager.safetyStatus(URL_A);
    host.answer(await nextCommand(host, 'safety-status', 1), status(2, [SELECTION_HOLD]));
    await expect(read).resolves.toMatchObject({ ok: true });
    expect(host.commands('git-coverage')).toEqual([]);
    expect(host.commands('confirm-git-coverage')).toEqual([]);
  });
});
