import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CloudFolderBindResult,
  CloudFolderBranchSelection,
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { NameSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import type { FolderSyncReply } from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_CHANGED_REFUSAL,
  type CloudFolderBinding,
  discoverFolderBranches,
  type FolderBranchDiscovery,
  type FolderPreflight,
  isPlainFolder,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  createGitFixture,
  type GitFixture,
} from '../../../../daemon/src/git-coverage/git-fixture.test-helper.ts';
import {
  type CloudBrain,
  type CloudCall,
  type CloudWorkspace,
  type FolderSyncCloud,
  folderSyncCloud,
} from './folder-sync-cloud.ts';
import { commandWord } from './folder-sync-running.ts';
import { createFolderSyncService, type FolderSyncManager } from './folder-sync-service.ts';
import { type PendingFolderBrain, pendingFolderBrains } from './pending-folder-brains.ts';

const ORIGIN = 'https://cloud.example';
const BRAIN_ID = 'a5e2c9d0-4b1f-4c3a-9e8d-7f6a5b4c3d2e';
const BRAIN_URL = `${ORIGIN}/brains/${BRAIN_ID}`;
const answered = <T>(value: T): CloudCall<T> => ({ kind: 'answered', value });

let base: string;
let folder: string;
const unreadable: string[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ok-folder-sync-service-'));
  folder = join(base, 'Notes');
  mkdirSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'a.md'), '# A\n');
  writeFileSync(join(folder, 'sub', 'b.md'), '# B\n');
});

afterEach(() => {
  for (const path of unreadable.splice(0)) chmodSync(path, 0o755);
  rmSync(base, { recursive: true, force: true });
});

function state(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder,
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

interface Rig {
  readonly created: {
    readonly idempotencyKey: string;
    readonly alias: string;
    readonly name: string;
    readonly workspaceId: string;
  }[];
  readonly binds: string[];
  readonly uploads: string[];
  cloudReads: number;
  creationReads: number;
  bindAnswers: CloudFolderBindResult[];
  afterPass: CloudFolderState;
  preflight: FolderPreflight;
  branches: FolderBranchDiscovery | null;
  readonly branchesChosen: (readonly CloudFolderBranchSelection[])[];
  brainHoldsFiles: boolean;
  bindings: CloudFolderBinding[];
  appSignedIn: boolean;
  workspaces: CloudWorkspace[];
  workspaceAnswers: (CloudCall<readonly CloudWorkspace[]> | null)[];
  createAnswers: Awaited<ReturnType<FolderSyncCloud['createBrain']>>[];
  creationAnswers: CloudCall<{ readonly status: 'pending' | 'succeeded' | 'failed' }>[];
  brainAnswers: CloudCall<CloudBrain>[];
  duringCreate: (() => void) | null;
  createGate: Promise<void> | null;
  duringPreview: (() => void) | null;
  previewGate: Promise<void> | null;
  previewAnswers: CloudCall<string>[];
  duringCredential: (() => void) | null;
  credentialGate: Promise<void> | null;
}

const BRAIN: CloudBrain = {
  id: BRAIN_ID,
  name: 'Notes',
  alias: 'notes',
  workspaceId: 'ws1',
  audience: 'team',
  url: `${ORIGIN}/acme/notes/`,
  projectUrl: BRAIN_URL,
  creationFailed: false,
};

function rig() {
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  let current: CloudFolderState | null = null;
  const r: Rig = {
    created: [],
    binds: [],
    uploads: [],
    cloudReads: 0,
    creationReads: 0,
    bindAnswers: [],
    afterPass: state({}),
    preflight: { ok: true, folder, populated: true },
    branches: null,
    branchesChosen: [],
    brainHoldsFiles: false,
    bindings: [],
    appSignedIn: false,
    workspaces: [{ id: 'ws1', alias: 'acme', name: 'Acme', kind: 'team', canCreateBrains: true }],
    workspaceAnswers: [],
    createAnswers: [],
    creationAnswers: [],
    brainAnswers: [],
    duringCreate: null,
    createGate: null,
    duringPreview: null,
    previewGate: null,
    previewAnswers: [],
    duringCredential: null,
    credentialGate: null,
  };
  const manager: FolderSyncManager = {
    preflightFolder: async () => r.preflight,
    branchProposal: async () => r.branches?.proposal ?? null,
    bind: async (brainUrl, _name, bound, answers) => {
      r.binds.push(`${brainUrl} ${bound}`);
      const scripted = r.bindAnswers.shift();
      if (scripted !== undefined) return scripted;
      const asked = { projectUrl: brainUrl, folder: bound ?? folder, projectName: 'Notes' };
      if (!r.brainHoldsFiles && !(await answers?.confirmSeedFolder?.(asked)))
        return { ok: false, reason: 'cancelled', message: 'Folder upload was cancelled.' };
      const found = r.branches;
      if (
        found !== null &&
        !isPlainFolder(found.proposal) &&
        !(
          found.proposal.confirmable &&
          found.proposal.blockers.some((blocker) => blocker.kind === 'detached')
        )
      ) {
        const chosen = await answers?.chooseBranches?.({ ...asked, proposal: found.proposal });
        if (!found.proposal.confirmable)
          return { ok: false, reason: 'branches-blocked', message: 'Git cannot be synced.' };
        if (chosen === null || chosen === undefined)
          return { ok: false, reason: 'cancelled', message: 'The branches were not confirmed.' };
        if (found.problems(chosen).length > 0)
          return { ok: false, reason: 'branch-selection-stale', message: 'Stale branches.' };
        r.branchesChosen.push(chosen);
      }
      if (!r.brainHoldsFiles) r.uploads.push(bound ?? folder);
      current = state({ phase: 'syncing', pending: 2 });
      return { ok: true, folder };
    },
    syncPassState: () => current,
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    rescan: async () => {
      current = r.afterPass;
      for (const listener of listeners) listener({ projectUrl: BRAIN_URL, state: current });
      return true;
    },
  };
  const cloud: FolderSyncCloud = {
    origin: ORIGIN,
    workspaces: async () => r.workspaceAnswers.shift() ?? answered(r.workspaces),
    workspaceAlias: async (workspaceId) =>
      answered(r.workspaces.find((workspace) => workspace.id === workspaceId)?.alias ?? null),
    previewAlias: async () => {
      r.duringPreview?.();
      if (r.previewGate !== null) await r.previewGate;
      return r.previewAnswers.shift() ?? answered('notes');
    },
    createBrain: async (input) => {
      r.created.push({
        idempotencyKey: input.idempotencyKey,
        alias: input.alias,
        name: input.name,
        workspaceId: input.workspaceId,
      });
      r.duringCreate?.();
      if (r.createGate !== null) await r.createGate;
      return r.createAnswers.shift() ?? answered({ brainId: BRAIN_ID });
    },
    creation: async () => {
      r.creationReads += 1;
      return r.creationAnswers.shift() ?? answered({ status: 'succeeded' });
    },
    brain: async () => r.brainAnswers.shift() ?? answered(BRAIN),
  };
  const pending = pendingFolderBrains(join(base, 'host'));
  const start = (store = pending) =>
    createFolderSyncService({
      home: base,
      cliCommand: 'open-knowledge-cloud',
      productName: 'OpenKnowledge Beta',
      hostKind: 'cli',
      appSignedIn: () => r.appSignedIn,
      manager,
      bindings: () => r.bindings,
      syncing: (work) => work(),
      ensureCredential: async () => {
        r.duringCredential?.();
        if (r.credentialGate !== null) await r.credentialGate;
      },
      cloud: async () => {
        r.cloudReads += 1;
        return cloud;
      },
      pending: store,
      lockHolder: async () => ({ pid: 4242, lockPath: '/state/locks/notes.lock' }),
      pollMs: 1,
      quietMs: 0,
    });
  const service = start();
  const restart = () => start(pendingFolderBrains(join(base, 'host')));
  const alreadySynced = (bindings: CloudFolderBinding[]) => {
    r.bindings = bindings;
    current = state({});
  };
  return { r, service, pending, alreadySynced, cloud, restart };
}

function refusedCall(
  code: Extract<CloudCall<never>, { kind: 'refused' }>['code'],
  retryable: boolean,
  sent: 'not-applied' | 'unknown' = 'not-applied',
): CloudCall<never> {
  return { kind: 'refused', code, message: `refused ${code}`, sent, retryable };
}

const signal = new AbortController().signal;
const create = (uploadConsent: boolean, waitMs = 5_000) =>
  ({ kind: 'create_from_folder', folder, uploadConsent, waitMs }) as const;

test('a folder with files and no upload consent is refused with its size and who will be able to open it, and nothing is made', async () => {
  const { r, service, pending } = rig();
  const uploadTo =
    'a new Cloud brain in the workspace Acme, which everyone in that workspace can open';
  const refusal = await service(create(false), signal);
  expect(refusal).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    files: 2,
    bytes: 8,
    folder,
    uploadTo,
  });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(`to be uploaded to ${uploadTo}. That needs the user's consent`);
  expect(refusal.message).toContain('who will be able to open the files');
  expect(r.created).toEqual([]);
  expect(pending.get(folder)).toBeNull();
});

test('in a personal workspace the consent answer says only the user will be able to open the files', async () => {
  const { r, service } = rig();
  r.workspaces = [
    { id: 'ws9', alias: 'jane', name: 'Jane', kind: 'personal', canCreateBrains: true },
  ];
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the personal workspace Jane, which only you can open',
  });
  expect(r.created).toEqual([]);
});

test('in a workspace of a kind this version does not know the consent answer names no audience', async () => {
  const { r, service } = rig();
  r.workspaces = [{ id: 'ws8', alias: 'lab', name: 'Lab', kind: null, canCreateBrains: true }];
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Lab',
  });
  expect(r.created).toEqual([]);
});

test('a folder preflight refuses is refused before Cloud is asked', async () => {
  const { r, service } = rig();
  r.preflight = {
    ok: false,
    reason: 'unsafe-location',
    unsafeLocation: 'home-directory',
    message: 'That is your home folder.',
  };
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'unsafe-location',
    unsafeLocation: 'home-directory',
  });
  expect(r.cloudReads).toBe(0);
});

test('with consent, the folder becomes a new brain and the answer waits for a finished pass', async () => {
  const { r, service, pending } = rig();
  const reply = await service(create(true), signal);
  expect(reply).toMatchObject({
    kind: 'report',
    report: {
      result: 'synced',
      created: true,
      brain: { id: BRAIN_ID, qualifiedName: 'acme/notes' },
      folder,
      phase: 'up-to-date',
      pending: 0,
    },
  });
  expect(r.binds).toEqual([`${BRAIN_URL} ${folder}`]);
  expect(pending.get(folder)).toBeNull();
});

test('a brain created but not bound is reported with its retry, and the retry finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'The folder could not be read.' }];
  const first = (await service(create(true), signal)) as Extract<
    FolderSyncReply,
    { kind: 'report' }
  >;
  expect(first.report).toMatchObject({
    result: 'created-not-synced',
    brain: { id: BRAIN_ID },
    failure: { code: 'folder-unreadable' },
    retry: { op: { kind: 'bind_folder', folder, uploadConsent: true } },
  });
  expect((pending.get(folder) as PendingFolderBrain).brainId).toBe(BRAIN_ID);

  const second = await service(create(true), signal);
  expect(second).toMatchObject({ kind: 'report', report: { result: 'synced', created: true } });
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).toBe(r.created[0]?.idempotencyKey);
  expect(pending.get(folder)).toBeNull();
});

test('a folder whose lock another process holds is blocked with that process and lock path', async () => {
  const { r, service } = rig();
  r.afterPass = state({ phase: 'paused', pauseReason: 'locked' });
  expect(await service(create(true, 50), signal)).toMatchObject({
    kind: 'report',
    report: {
      result: 'blocked',
      blocked: { code: 'locked', holderPid: 4242, lockPath: '/state/locks/notes.lock' },
    },
  });
});

test.each([
  ['sync-state-outdated', 'This folder needs a fresh copy from the cloud.'],
  ['sync-state-damaged', "This folder's sync records are damaged."],
] as const)(
  'a folder paused for %s is blocked with what happened, how to go on and where both copies are',
  async (pauseReason, title) => {
    const { r, service } = rig();
    r.afterPass = state({ phase: 'paused', pauseReason, syncStateBackup: '/home/backups/one' });
    const blocked = reportOf(await service(create(true, 50), signal));
    expect(blocked).toMatchObject({ result: 'blocked', blocked: { code: 'needs-attention' } });
    if (blocked.result !== 'blocked') throw new Error('unreachable');
    expect(blocked.blocked.message).toContain(title);
    expect(blocked.blocked.message).toContain(`folder-sync off --brain ${BRAIN_ID}\``);
    expect(blocked.blocked.message).toContain(`brains bind_folder --brain ${BRAIN_ID} --op.folder`);
    expect(blocked.blocked.message).toContain(`Original folder: ${folder}`);
    expect(blocked.blocked.message).toContain('Backup of the sync records: /home/backups/one');
  },
);

test('a pass still working at the deadline answers syncing', async () => {
  const { r, service } = rig();
  r.afterPass = state({ phase: 'syncing', pending: 3 });
  expect(await service(create(true, 50), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'syncing', pending: 3 },
  });
});

test('with more than one workspace able to hold it, the brain is not created until one is named, and a workspace that cannot hold it is not offered', async () => {
  const { r, service } = rig();
  r.workspaces.push(
    { id: 'ws2', alias: 'beta', name: 'Beta', kind: 'team', canCreateBrains: true },
    { id: 'ws3', alias: 'gamma', name: 'Gamma', kind: 'team', canCreateBrains: false },
  );
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [
      { id: 'ws1', name: 'Acme' },
      { id: 'ws2', name: 'Beta' },
    ],
  });
  expect(r.created).toEqual([]);
  expect(await service({ ...create(true), workspaceId: 'beta' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
});

test('when the chosen workspace disappears, the refusal lists the others and the next call must name one before anything is created', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  const lost = await service(create(true), signal);
  r.workspaces.splice(0, r.workspaces.length, {
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(lost).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (lost.kind !== 'refused') throw new Error('unreachable');
  expect(lost.message).toContain('Ask the user which workspace to use instead');
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);

  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('a workspace that disappears while an unanswered creation is replayed keeps that creation, so it is replayed again once the workspace is back', async () => {
  const { r, service, pending } = rig();
  r.createAnswers.push(refusedCall('cloud-unavailable', true, 'unknown'));
  await service(create(true), signal);
  const recorded = pending.get(folder) as PendingFolderBrain;
  expect(recorded).not.toBeNull();

  r.createAnswers.push(refusedCall('workspace-required', false));
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(pending.get(folder)).toEqual(recorded);

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced', created: true },
  });
  expect(r.created.map((entry) => [entry.idempotencyKey, entry.alias])).toEqual([
    [recorded.idempotencyKey, recorded.alias],
    [recorded.idempotencyKey, recorded.alias],
    [recorded.idempotencyKey, recorded.alias],
  ]);
});

test('naming a workspace to see what a populated folder would upload does not let a later unnamed call pick one without a new consent step', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  await service(create(true), signal);
  r.workspaces.splice(0, r.workspaces.length, {
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Beta, which everyone in that workspace can open',
  });
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
});

test('a lost destination keeps its refusal when the workspaces cannot be listed, without the lookup error text', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  r.workspaceAnswers.push(null, refusedCall('cloud-unavailable', true));
  const unlisted = await service(create(true), signal);
  expect(unlisted).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(unlisted).not.toHaveProperty('workspaces');
  if (unlisted.kind !== 'refused') throw new Error('unreachable');
  expect(unlisted.message).toContain('could not be listed right now');
  expect(unlisted.message).not.toContain('refused cloud-unavailable');
});

test('a lost destination with no other workspace able to hold the brain says so instead of asking the user to choose', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  r.workspaceAnswers.push(null, answered([]));
  const none = await service(create(true), signal);
  expect(none).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(none).not.toHaveProperty('workspaces');
  if (none.kind !== 'refused') throw new Error('unreachable');
  expect(none.message).toContain(
    'No other workspace this account belongs to can hold a new brain.',
  );
  expect(none.message).not.toContain('Ask the user which workspace');
});

test('a process the standalone CLI started refuses while the app is signed in', async () => {
  const { r, service } = rig();
  r.appSignedIn = true;
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'app-account-owns-sync' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('The OpenKnowledge Beta app is signed in on this computer');
  expect(r.cloudReads).toBe(0);
});

test('a sync pass for a folder that is not synced is refused', async () => {
  const { service } = rig();
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'refused', code: 'not-bound' });
});

test('a sync pass for a synced folder reports the finished pass', async () => {
  const { r, service } = rig();
  r.bindings = [{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }];
  await service(create(true), signal);
  r.afterPass = state({ phase: 'up-to-date', pending: 0 });
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced', created: false } });
});

type Report = Extract<FolderSyncReply, { kind: 'report' }>['report'];

function reportOf(reply: FolderSyncReply): Report {
  if (reply.kind !== 'report') throw new Error(`expected a report, got ${JSON.stringify(reply)}`);
  return reply.report;
}

const bind = (uploadConsent: boolean) =>
  ({ kind: 'bind_folder', folder, brainId: BRAIN_ID, uploadConsent, waitMs: 5_000 }) as const;

test('a blocked bind whose workspace alias cannot be read names the brain by its URL in the command it prints', async () => {
  const { r, service, cloud } = rig();
  cloud.workspaceAlias = async () => refusedCall('cloud-unavailable', true);
  r.afterPass = state({ phase: 'paused', pauseReason: 'folder-missing' });
  const blocked = reportOf(await service(bind(true), signal));
  expect(blocked).toMatchObject({ result: 'blocked', blocked: { code: 'folder-missing' } });
  if (blocked.result !== 'blocked') throw new Error('unreachable');
  expect(blocked.blocked.message).toContain(`folder-sync reconnect --brain ${BRAIN_URL}\`.`);
});

test('a folder that gains files between the check and the bind sends the agent back to ask, and its retry carries no consent', async () => {
  const { r, service } = rig();
  r.preflight = { ok: true, folder, populated: false };
  const created = reportOf(await service(create(false), signal));
  expect(created).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'upload-consent-required' },
    retry: {
      brain: 'acme/notes',
      op: { kind: 'bind_folder', folder, uploadConsent: false },
    },
  });
  if (created.result !== 'created-not-synced') throw new Error('unreachable');
  expect(created.failure.message).toContain('2 files');
  expect(created.failure.message).toContain(
    'to be uploaded to the Cloud brain acme/notes, which everyone in its workspace can open.',
  );
  expect(created.retry.command).not.toContain('--op.uploadConsent');
  expect(created.next).toMatch(
    /Only if the user agrees, finish by running `[^`]+ --op\.uploadConsent`/,
  );
  expect(r.uploads).toEqual([]);
});

test('a new brain whose folder is linked but could not start syncing is reported as blocked, not as a brain the folder still has to be bound to', async () => {
  const { r, service, pending, alreadySynced } = rig();
  alreadySynced([]);
  r.bindAnswers = [{ ok: false, reason: 'not-started', folder, message: 'spawn EAGAIN' }];
  r.afterPass = state({ phase: 'error', lastError: 'spawn EAGAIN', startRetry: 'waiting' });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'blocked',
    created: true,
    folder,
    phase: 'error',
    blocked: { code: 'error', message: expect.stringContaining('folder-sync status') },
  });
  expect(r.binds).toHaveLength(1);
  expect(pending.get(folder)).toBeNull();
});

test('a new brain whose folder sync Cloud refuses to register for an app below its minimum version keeps that brain, asks for the update, and syncs into the same brain after it', async () => {
  const { r, service, pending } = rig();
  r.afterPass = state({
    phase: 'paused',
    safety: {
      bindingId: 'binding-1',
      generation: 4,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'protocol-upgrade-required',
          since: 1,
          detail: { cause: 'client-outdated', refusal: 'client-outdated', source: 'folder-sync' },
        },
      ],
    },
  });
  const held = reportOf(await service(create(true), signal));
  expect(held).toMatchObject({
    result: 'blocked',
    created: true,
    brain: { id: BRAIN_ID, qualifiedName: 'acme/notes' },
    blocked: { code: 'needs-attention' },
  });
  if (held.result !== 'blocked') throw new Error('unreachable');
  expect(held.blocked.message).toContain('Update the app');
  expect(held.blocked.message).toContain(
    'The folder stays linked to the Cloud brain acme/notes, so do not make another brain for it',
  );
  expect(held.blocked.message).toContain(
    `\`open-knowledge-cloud brains sync_folder --op.folder ${commandWord(folder)}\``,
  );
  expect(pending.get(folder)).toBeNull();

  r.bindings = [{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }];
  r.afterPass = state({ phase: 'up-to-date', pending: 0 });
  expect(
    await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced', brain: { id: BRAIN_ID } } });
  expect(r.created).toHaveLength(1);
  expect(r.uploads).toEqual([folder]);
});

test('a new brain whose folder sync hold names the app version only as a later cause still asks for the update', async () => {
  const { r, service } = rig();
  r.afterPass = state({
    phase: 'paused',
    safety: {
      bindingId: 'binding-1',
      generation: 4,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'protocol-upgrade-required',
          since: 1,
          detail: { cause: 'registration', source: 'folder-sync' },
          causes: [
            { since: 1, detail: { cause: 'registration', source: 'folder-sync' } },
            {
              since: 2,
              detail: {
                cause: 'client-outdated',
                refusal: 'client-outdated',
                source: 'folder-sync',
              },
            },
          ],
        },
      ],
    },
  });
  const held = reportOf(await service(create(true), signal));
  if (held.result !== 'blocked') throw new Error('expected a blocked report');
  expect(held.blocked.code).toBe('needs-attention');
  expect(held.blocked.message).toContain('Update the app');
  expect(held.blocked.message).toContain(
    'The folder stays linked to the Cloud brain acme/notes, so do not make another brain for it',
  );
  expect(held.blocked.message).not.toContain('folder-sync status');
});

test('a new brain whose folder sync is held for a reason other than the app version, or whose folder went missing, keeps that step instead of asking for an update', async () => {
  const upgradeHold = (cause: string) => ({
    kind: 'protocol-upgrade-required',
    since: 1,
    detail: { cause, source: 'folder-sync' },
  });
  const safety = (cause: string) => ({
    bindingId: 'binding-1',
    generation: 4,
    phase: 'paused' as const,
    rescanRequired: false,
    holds: [upgradeHold(cause)],
  });

  const batchStatus = rig();
  batchStatus.r.afterPass = state({ phase: 'paused', safety: safety('batch-status') });
  const unknownBatch = reportOf(await batchStatus.service(create(true), signal));
  if (unknownBatch.result !== 'blocked') throw new Error('expected a blocked report');
  expect(unknownBatch.blocked.code).toBe('needs-attention');
  expect(unknownBatch.blocked.message).toContain('folder-sync status');
  expect(unknownBatch.blocked.message).not.toContain('Update the app');

  const missing = rig();
  missing.r.afterPass = state({
    phase: 'paused',
    pauseReason: 'folder-missing',
    safety: safety('client-outdated'),
  });
  const gone = reportOf(await missing.service(create(true), signal));
  if (gone.result !== 'blocked') throw new Error('expected a blocked report');
  expect(gone.blocked.code).toBe('folder-missing');
  expect(gone.blocked.message).toContain('The folder is gone.');
  expect(gone.blocked.message).not.toContain('Update the app');
});

test('binding a folder with files to an empty brain without consent uploads nothing and asks with its size; with consent it uploads', async () => {
  const { r, service } = rig();
  expect(await service(bind(false), signal)).toMatchObject({
    kind: 'refused',
    code: 'upload-consent-required',
    files: 2,
    bytes: 8,
    uploadTo: 'the Cloud brain acme/notes, which everyone in its workspace can open',
  });
  expect(r.uploads).toEqual([]);
  expect(reportOf(await service(bind(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.uploads).toEqual([folder]);
});

test('binding to a brain only the people added to it can open says so in the consent answer', async () => {
  const { r, service } = rig();
  r.brainAnswers = [answered({ ...BRAIN, audience: 'restricted' })];
  expect(await service(bind(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'the Cloud brain acme/notes, which only the people added to it can open',
  });
  expect(r.uploads).toEqual([]);
});

test('binding to a brain whose audience this version cannot name names no audience in the consent answer', async () => {
  const { r, service } = rig();
  r.brainAnswers = [answered({ ...BRAIN, audience: null })];
  expect(await service(bind(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'the Cloud brain acme/notes',
  });
  expect(r.uploads).toEqual([]);
});

test('a creation finished by bind_folder leaves no record, so a later create_from_folder makes a new brain', async () => {
  const { r, service, pending } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'The folder could not be read.' }];
  const first = reportOf(await service(create(true), signal));
  expect(first.result).toBe('created-not-synced');
  expect(pending.get(folder)).not.toBeNull();
  expect(reportOf(await service(bind(true), signal))).toMatchObject({ result: 'synced' });
  expect(pending.get(folder)).toBeNull();
  await service(create(true), signal);
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a call that names another brain while one is being made from the folder is refused and makes nothing', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service(create(true, 0), signal))).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'brain-not-ready' },
  });
  r.workspaces.push({
    id: 'ws2',
    alias: 'beta',
    name: 'Beta',
    kind: 'team',
    canCreateBrains: true,
  });
  expect(
    await service({ ...create(true), name: 'Elsewhere', workspaceId: 'beta' }, signal),
  ).toMatchObject({ kind: 'refused', code: 'invalid-arguments' });
  expect(r.created).toHaveLength(1);
});

test('the retry a not-ready brain names, and a retry after an unconfirmed create, finish the same brain with the same key', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  expect(notReady.failure.code).toBe('brain-not-ready');
  const { kind: _kind, ...replayed } = notReady.retry.op;
  expect(
    reportOf(await service({ ...create(true), ...replayed, kind: 'create_from_folder' }, signal)),
  ).toMatchObject({ result: 'synced', created: true });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
  expect(r.created).toHaveLength(3);
});

test('a resend Cloud turns away after the brain was made keeps that brain, so the next retry finishes it with the same key', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  expect(notReady).toMatchObject({ result: 'created-not-synced', brain: { id: BRAIN_ID } });
  r.createAnswers = [refusedCall('cloud-unavailable', true)];
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
    brain: { id: BRAIN_ID },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a first create Cloud refuses answers with the refusal as Cloud sent it and frees the folder for a fresh create', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('alias-taken', false)];
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'alias-taken',
    message: 'refused alias-taken',
    retryable: false,
    folder,
  });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created).toHaveLength(2);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a resend Cloud refuses for good after the brain was made names that brain and the bind_folder route', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('brain-action-permission', false)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({
    kind: 'refused',
    code: 'brain-action-permission',
    retryable: false,
    folder,
  });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    'refused brain-action-permission. The brain acme/notes, which an earlier call made from this folder, exists.',
  );
  expect(refusal.message).toContain(
    `call \`bind_folder\` with brain acme/notes, folder ${folder} and uploadConsent true`,
  );
  expect(refusal.message).toContain('open-knowledge-cloud brains bind_folder --brain acme/notes');
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('the consent answer names the workspace the call asks for, not another one able to hold the brain', async () => {
  const { r, service } = rig();
  r.workspaces.push({
    id: 'ws2',
    alias: 'jane',
    name: 'Jane',
    kind: 'personal',
    canCreateBrains: true,
  });
  expect(await service({ ...create(false), workspaceId: 'jane' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the personal workspace Jane, which only you can open',
  });
  expect(r.created).toEqual([]);
});

test('after a create whose answer was lost, a resend whose answer cannot be read keeps the key, so the next call finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('cloud-unavailable', false, 'unknown'),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    'refused cloud-unavailable. Cloud may still have made the brain acme/notes from this folder',
  );
  expect(pending.get(folder)).not.toBeNull();
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a sign-in that ends after the brain was made is answered as a sign-in, offers no bind route and keeps the brain for the next call', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('cloud-cli-sign-in-required', false)];
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
    message: 'refused cloud-cli-sign-in-required',
    retryable: false,
    folder,
  });
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('a resend that finds the brain an earlier call made gone frees the folder for a new one', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('cloud-brain-required', false)];
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('cloud-brain-required');
  expect(refusal.message).toContain('is gone, so the next call makes a new one');
  expect(refusal.message).not.toContain('bind_folder');
  expect(pending.get(folder)).toBeNull();
});

test('after a create whose answer was lost, a taken alias frees the folder and says no brain was made, so the next call takes a fresh key', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('alias-taken', false),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('alias-taken');
  expect(refusal.message).toContain('refused alias-taken. No brain was made from this folder.');
  expect(pending.get(folder)).toBeNull();
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.created[2]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('after a create whose answer was lost, a lasting refusal frees the folder and names the brain it may have made with the bind route', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('brain-action-permission', false),
  ];
  await service(create(true), signal);
  const refusal = await service(create(true), signal);
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.code).toBe('brain-action-permission');
  expect(refusal.message).toContain(
    'refused brain-action-permission. An earlier call from this folder may already have made the brain acme/notes',
  );
  expect(refusal.message).toContain(`folder ${folder} and uploadConsent true`);
  expect(pending.get(folder)).toBeNull();
});

test('after a create whose answer was lost, an outdated-app refusal of the resend keeps its key, so the call after the update finishes the same brain', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('client-outdated', false),
  ];
  await service(create(true), signal);
  expect(await service(create(true), signal)).toEqual({
    kind: 'refused',
    code: 'client-outdated',
    message:
      'refused client-outdated. An earlier call from this folder may already have made the brain acme/notes. After the update, call again with the same arguments: that call finishes this brain instead of making another.',
    retryable: false,
    folder,
  });
  expect(pending.get(folder)).not.toBeNull();

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced', created: true, brain: { id: BRAIN_ID } },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((made) => made.idempotencyKey)).size).toBe(1);
});

test('an outdated-app refusal of a resend after the brain was made names that brain and keeps it for the call after the update', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.createAnswers = [refusedCall('client-outdated', false)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'client-outdated', retryable: false });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(
    'The brain acme/notes, which an earlier call made from this folder, exists. After the update, call again',
  );
  expect(pending.get(folder)).toMatchObject({ brainId: BRAIN_ID });
});

test('a resend Cloud turns away after a create whose answer was lost keeps its key, so the next retry finishes the same brain', async () => {
  const { r, service } = rig();
  r.createAnswers = [
    refusedCall('cloud-unavailable', true, 'unknown'),
    refusedCall('cloud-unavailable', true),
  ];
  for (let call = 0; call < 2; call += 1)
    expect(await service(create(true), signal)).toMatchObject({
      kind: 'refused',
      code: 'cloud-unavailable',
      retryable: true,
    });
  expect(reportOf(await service(create(true), signal))).toMatchObject({
    result: 'synced',
    created: true,
    brain: { id: BRAIN_ID },
  });
  expect(r.created).toHaveLength(3);
  expect(new Set(r.created.map((sent) => sent.idempotencyKey)).size).toBe(1);
});

test('a brain deleted while it was being made ends the wait at once with its own code and frees the folder for a new one', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [refusedCall('cloud-brain-required', false)];
  expect(await service(create(true, 60_000), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
  expect(r.creationReads).toBe(1);
  expect(pending.get(folder)).toBeNull();
});

test('a sign-in that ends while the brain is being made is reported as itself, and a passing outage keeps waiting', async () => {
  const { r, service } = rig();
  r.creationAnswers = [refusedCall('cloud-cli-sign-in-required', false)];
  expect(await service(create(true, 60_000), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
  });
  r.creationAnswers = [
    refusedCall('cloud-unavailable', true),
    refusedCall('cloud-unavailable', true),
  ];
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.creationReads).toBe(4);
});

let gitFixture: GitFixture | undefined;

afterEach(() => {
  gitFixture?.cleanup();
  gitFixture = undefined;
});

async function gitFolder(
  shape: 'on a branch' | 'on a detached HEAD' | 'with an unreadable HEAD',
): Promise<{ readonly repo: string; readonly found: FolderBranchDiscovery }> {
  gitFixture = createGitFixture('ok-folder-sync-git-');
  const repo = gitFixture.initRepo(gitFixture.path('Notes'), { branch: 'work' });
  if (shape === 'on a detached HEAD') gitFixture.git(repo, ['checkout', '-q', '--detach']);
  if (shape === 'with an unreadable HEAD') writeFileSync(join(repo, '.git', 'HEAD'), 'not a ref\n');
  const found = await discoverFolderBranches(repo, {
    git: { kind: 'available', git: await gitFixture.trustedGit() },
  });
  return { repo, found };
}

test('a folder on a Git branch passes the check and binds with that branch, with no person asked', async () => {
  const { repo, found } = await gitFolder('on a branch');
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.created).toHaveLength(1);
  expect(r.branchesChosen).toEqual([[{ coverageRoot: '', branchRef: 'refs/heads/work' }]]);
});

test('a folder on a detached HEAD passes the check and binds without a branch choice', async () => {
  const { repo, found } = await gitFolder('on a detached HEAD');
  expect(found.proposal.confirmable).toBe(true);
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  expect(reportOf(await service(create(true), signal))).toMatchObject({ result: 'synced' });
  expect(r.branchesChosen).toEqual([]);
});

test('a folder whose Git repository cannot be synced as it is is refused before any Cloud brain exists', async () => {
  const { repo, found } = await gitFolder('with an unreadable HEAD');
  expect(found.proposal.confirmable).toBe(false);
  const { r, service } = rig();
  r.preflight = { ok: true, folder: repo, populated: true };
  r.branches = found;
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'git-branches-required' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain(`${join(repo, '.git')} could not be checked`);
  expect(refusal.message).toContain('No Cloud brain was created.');
  expect(r.cloudReads).toBe(0);
  expect(r.created).toEqual([]);
});

test.each([
  ['request-access', 'brain-action-permission', false],
  ['project-missing', 'cloud-brain-required', false],
  ['retry', 'cloud-unavailable', true],
  ['reconnect', 'cloud-unavailable', true],
] as const)('a bind Cloud refuses with advice %s answers %s', async (advice, code, retryable) => {
  const { r, service } = rig();
  r.bindAnswers = [{ ok: false, reason: 'error', message: 'Cloud said no.', advice }];
  expect(await service(bind(true), signal)).toMatchObject({ kind: 'refused', code, retryable });
});

test('a bind refused for sign-in answers the sign-in code, and a local read failure answers folder-unreadable', async () => {
  const { r, service } = rig();
  r.bindAnswers = [
    {
      ok: false,
      reason: 'unavailable',
      message: 'Sign in to this brain before keeping a local folder.',
    },
    { ok: false, reason: 'error', message: 'The folder could not be read.' },
  ];
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-cli-sign-in-required',
  });
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'folder-unreadable',
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder with a subfolder it cannot read still gets the consent answer, counted as a lower bound',
  async () => {
    const locked = join(folder, 'private');
    mkdirSync(locked);
    writeFileSync(join(locked, 'c.md'), '# C\n');
    chmodSync(locked, 0o000);
    unreadable.push(locked);
    const { service } = rig();
    const refusal = await service(create(false), signal);
    expect(refusal).toMatchObject({
      kind: 'refused',
      code: 'upload-consent-required',
      files: 2,
      countComplete: false,
    });
    if (refusal.kind !== 'refused') throw new Error('unreachable');
    expect(refusal.message).toContain('at least 2 files');
  },
);

test('a relative folder on a connection with no folder, and a home folder of another user, are refused as not absolute; ~/ resolves against home', async () => {
  const { service, alreadySynced } = rig();
  for (const named of ['Notes', '~someone/Notes'])
    expect(
      await service({ kind: 'sync_folder', target: { folder: named }, waitMs: 1_000 }, signal),
    ).toMatchObject({ kind: 'refused', code: 'folder-not-absolute' });
  alreadySynced([{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }]);
  expect(
    reportOf(
      await service({ kind: 'sync_folder', target: { folder: '~/Notes' }, waitMs: 1_000 }, signal),
    ),
  ).toMatchObject({ result: 'synced', folder });
});

test('a folder recorded under another letter case is found by its real path where the disk ignores case', async (context) => {
  const recorded = join(base, 'notes');
  if (!existsSync(recorded)) context.skip();
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder: recorded, principalId: 'p1' }]);
  expect(
    reportOf(await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal)),
  ).toMatchObject({ result: 'synced', folder: recorded });
});

test('a sync pass named by brain finds the folder synced with that brain', async () => {
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder, principalId: 'p1' }]);
  expect(
    reportOf(
      await service({ kind: 'sync_folder', target: { brainId: BRAIN_ID }, waitMs: 1_000 }, signal),
    ),
  ).toMatchObject({ result: 'synced', folder });
});

test('a brain deleted after a creation was left unfinished no longer blocks a call that names a new brain', async () => {
  const { r, service, pending } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [refusedCall('cloud-brain-required', false)];
  expect(reportOf(await service({ ...create(true), name: 'Elsewhere' }, signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
  expect(pending.get(folder)).toBeNull();
});

function cloudAnswering(body: unknown, status = 200): FolderSyncCloud {
  return folderSyncCloud({
    origin: ORIGIN,
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () => Response.json(body, { status }),
  });
}

const FAILED_BRAIN_READ = {
  id: BRAIN_ID,
  kind: 'cloud',
  brainId: BRAIN_ID,
  workspaceId: 'ws1',
  name: 'Notes',
  alias: BRAIN_ID,
  description: '',
  status: 'failed',
  createdAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T10:10:00.000Z',
  ...brainCapabilities({ kind: 'creation_failed' }),
  lastOpenedAt: null,
  owners: [],
};

test('a creation Cloud reports as failed no longer blocks a brain the call names', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
  expect(reportOf(await service({ ...create(true), name: 'Elsewhere' }, signal))).toMatchObject({
    result: 'synced',
    created: true,
  });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
  expect(r.created[1]?.idempotencyKey).not.toBe(r.created[0]?.idempotencyKey);
});

test('a call that names no brain does not carry its consent to a new brain after the earlier one failed', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.brainAnswers = [await cloudAnswering(FAILED_BRAIN_READ).brain(BRAIN_ID)];
  const refusal = await service(create(true), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('call again with its workspaceId, name or alias');
  expect(r.created).toHaveLength(1);
});

test('a resent create Cloud answers with a failed brain ends as failed with its reason, without another read or an upload', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  r.createAnswers = [
    await cloudAnswering(FAILED_BRAIN_READ, 201).createBrain({
      workspaceId: 'ws1',
      name: 'Notes',
      alias: 'notes',
      idempotencyKey: 'k',
    }),
  ];
  const unread = [refusedCall('cloud-unavailable', true)];
  r.creationAnswers = [...unread];
  r.brainAnswers = [...unread];
  const refusal = await service(create(true, 0), signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toBe('Cloud could not create the brain.');
  expect(r.creationAnswers).toHaveLength(1);
  expect(r.brainAnswers).toHaveLength(1);
  expect(r.uploads).toEqual([]);
  expect(pending.get(folder)).toBeNull();
});

test('a delayed create answer leaves alone the record a newer call saved for the same folder', async () => {
  const { r, service, pending } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  const earlier = pending.get(folder);
  if (earlier === null) throw new Error('unreachable');
  const newer = { ...earlier, name: 'Elsewhere', alias: 'elsewhere', idempotencyKey: 'newer-key' };
  for (const answer of [
    answered({ brainId: BRAIN_ID }),
    await cloudAnswering(FAILED_BRAIN_READ, 201).createBrain({
      workspaceId: 'ws1',
      name: 'Notes',
      alias: 'notes',
      idempotencyKey: 'k',
    }),
  ]) {
    pending.put(earlier);
    r.createAnswers = [answer];
    r.duringCreate = () => pending.put(newer);
    r.creationAnswers = [answered({ status: 'failed' })];
    const reply = await service(create(true, 0), signal);
    expect(reply).toMatchObject({ kind: 'refused', code: 'brain-create-failed' });
    if (reply.kind !== 'refused') throw new Error('unreachable');
    expect(reply.message).toBe('Cloud could not create the brain.');
    expect(pending.get(folder)).toEqual(newer);
  }
});

test('a creation whose brain was synced some other way, such as from the app, no longer blocks a new brain', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  r.bindings = [{ projectUrl: BRAIN_URL, folder: join(base, 'Elsewhere'), principalId: 'p1' }];
  await service({ ...create(true), name: 'Second' }, signal);
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Second']);
});

test('a create Cloud never confirmed does not block a call that names a new brain, and is not offered for deletion', async () => {
  const { r, service } = rig();
  r.createAnswers = [refusedCall('cloud-unavailable', true, 'unknown')];
  await service(create(true), signal);
  const second = await service({ ...create(true), name: 'Elsewhere' }, signal);
  expect(second).not.toMatchObject({ kind: 'refused' });
  expect(r.created.map((sent) => sent.name)).toEqual(['Notes', 'Elsewhere']);
});

test('a refusal for a brain still being made names a step the agent can take and one only the user can', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  await service(create(true, 0), signal);
  const refusal = await service({ ...create(true), name: 'Elsewhere' }, signal);
  expect(refusal).toMatchObject({ kind: 'refused', code: 'invalid-arguments' });
  if (refusal.kind !== 'refused') throw new Error('unreachable');
  expect(refusal.message).toContain('Call again without name, alias and workspaceId');
  expect(refusal.message).toContain('ask the user to delete acme/notes');
});

test('a wait that runs out on Cloud refusals reports the last refusal, not a brain still being prepared', async () => {
  const { r, service } = rig();
  r.creationAnswers = Array.from({ length: 50 }, () => refusedCall('cloud-unavailable', true));
  const report = reportOf(await service(create(true, 0), signal));
  expect(report).toMatchObject({
    result: 'created-not-synced',
    failure: { code: 'cloud-unavailable', message: 'refused cloud-unavailable' },
  });
});

test('an account that changes while the folder is set up asks for a retry, not a sign-in', async () => {
  const { r, service } = rig();
  r.bindAnswers = [{ ok: false, reason: 'unavailable', message: ACCOUNT_CHANGED_REFUSAL.message }];
  expect(await service(bind(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: true,
  });
});

test('a folder recorded under a link to it is found by its real path on any disk', async () => {
  const linked = join(base, 'Linked');
  symlinkSync(folder, linked);
  const { service, alreadySynced } = rig();
  alreadySynced([{ projectUrl: BRAIN_URL, folder: linked, principalId: 'p1' }]);
  expect(
    reportOf(await service({ kind: 'sync_folder', target: { folder }, waitMs: 1_000 }, signal)),
  ).toMatchObject({ result: 'synced', folder: linked });
});

const ACME: CloudWorkspace = {
  id: 'ws1',
  alias: 'acme',
  name: 'Acme',
  kind: 'team',
  canCreateBrains: true,
};
const BETA: CloudWorkspace = {
  id: 'ws2',
  alias: 'beta',
  name: 'Beta',
  kind: 'team',
  canCreateBrains: true,
};
const GAMMA: CloudWorkspace = {
  id: 'ws3',
  alias: 'gamma',
  name: 'Gamma',
  kind: 'team',
  canCreateBrains: true,
};
const WORKSPACE_GONE = {
  code: 'NOT_FOUND',
  message: 'Not found',
  data: { resource: 'workspace' },
};
const BRAIN_GONE = {
  code: 'NOT_FOUND',
  message: 'Not found',
  data: { resource: 'brain' },
};
const workspaceGoneOnCreate = () =>
  cloudAnswering(WORKSPACE_GONE, 404).createBrain({
    workspaceId: 'ws1',
    name: 'Notes',
    alias: 'notes',
    idempotencyKey: 'synthetic-key',
  });

test('a consented call that names no workspace does not upload to a workspace other than the one the user was asked about', async () => {
  const { r, service } = rig();
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Acme, which everyone in that workspace can open',
  });
  r.workspaces = [BETA];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('Ask the user which workspace to use');
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);

  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws2']);
});

test('after a restart, a consented call that names no workspace still does not pick another workspace once the chosen one is gone', async () => {
  const { r, service, restart } = rig();
  r.createAnswers.push(await workspaceGoneOnCreate());
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  r.workspaces = [BETA];

  const restarted = restart();
  expect(await restarted(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('a retry that names no workspace after the brain being made can no longer be read does not make a new brain in another workspace', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service(create(true, 0), signal))).toMatchObject({
    result: 'created-not-synced',
  });
  r.workspaces = [BETA];
  r.brainAnswers = [await cloudAnswering(BRAIN_GONE, 404).brain(BRAIN_ID)];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws2', name: 'Beta' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('the printed retry for a brain still being made names the same workspace, name and alias as the structured retry', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(await service(create(true, 0), signal));
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  expect(notReady.retry.op).toMatchObject({
    kind: 'create_from_folder',
    workspaceId: 'ws1',
    name: 'Notes',
    alias: 'notes',
    uploadConsent: true,
  });
  expect(notReady.retry.command).toBe(
    `open-knowledge-cloud brains create_from_folder --op.folder ${commandWord(folder)} --op.workspaceId ws1 --op.name Notes --op.alias notes --op.uploadConsent`,
  );
});

test('after the user was asked about another workspace, a consented call that names no workspace does not finish an upload an earlier call started elsewhere', async () => {
  const { r, service, pending } = rig();
  r.workspaces = [ACME, BETA];
  r.createAnswers.push(refusedCall('cloud-unavailable', true, 'unknown'));
  await service({ ...create(true), workspaceId: 'ws1' }, signal);
  const recorded = pending.get(folder) as PendingFolderBrain;
  expect(recorded.workspaceId).toBe('ws1');

  r.workspaces = [BETA];
  r.createAnswers.push(await workspaceGoneOnCreate());
  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Beta, which everyone in that workspace can open',
  });
  r.workspaces = [ACME, BETA];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('Ask the user which workspace to use');
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws1']);
  expect(r.uploads).toEqual([]);
});

test('a creation that failed after the user chose a workspace does not let a later consented call that names no workspace pick another one', async () => {
  const { r, service } = rig();
  r.createAnswers.push(await workspaceGoneOnCreate());
  await service(create(true), signal);
  r.workspaces = [BETA];
  r.creationAnswers = [answered({ status: 'failed' })];
  expect(await service({ ...create(true), workspaceId: 'ws2' }, signal)).toMatchObject({
    kind: 'refused',
    code: 'brain-create-failed',
  });
  r.workspaces = [GAMMA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    workspaces: [{ id: 'ws3', name: 'Gamma' }],
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
  expect(r.uploads).toEqual([]);
});

const askedAboutBetaWhileCreatingInAcme = async (
  r: Rig,
  service: ReturnType<typeof rig>['service'],
): Promise<FolderSyncReply> => {
  r.workspaces = [ACME, BETA];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  const first = service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Beta, which everyone in that workspace can open',
  });
  release.resolve();
  return first;
};

test('a Cloud answer that arrives after the user was asked about another workspace does not let a later consented call that names no workspace finish the earlier upload', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await askedAboutBetaWhileCreatingInAcme(r, service))).toMatchObject({
    result: 'created-not-synced',
  });

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
  expect(r.uploads).toEqual([]);
});

test('after a creation that Cloud accepted late fails, a consented call that names no workspace goes to the workspace the user was last asked about', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'failed' })];
  expect(await askedAboutBetaWhileCreatingInAcme(r, service)).toMatchObject({
    kind: 'refused',
    code: 'brain-create-failed',
  });
  r.workspaces = [BETA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('a Cloud refusal that arrives after the user was asked about another workspace does not stop a later consented call from going to that workspace', async () => {
  const { r, service } = rig();
  r.createAnswers.push(refusedCall('workspace-required', false));
  expect(await askedAboutBetaWhileCreatingInAcme(r, service)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  r.workspaces = [BETA];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2']);
});

test('when Cloud already made the brain in one workspace and the user was last asked about another, the refusal names the call that finishes that brain', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service({ ...create(true, 0), workspaceId: 'ws1' }, signal))).toMatchObject(
    { result: 'created-not-synced' },
  );
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('call again with ws1 as workspaceId');

  expect(await service({ ...create(true), workspaceId: 'ws1' }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws1']);
  expect(r.created[1]?.idempotencyKey).toBe(r.created[0]?.idempotencyKey);
  expect(r.uploads).toEqual([folder]);
});

test('the retry for a brain still being made from a folder whose name has surrounding spaces finishes the same brain once its name is read like any caller-supplied name', async () => {
  const { r, service } = rig();
  const spaced = join(base, ' Notes ');
  mkdirSync(spaced);
  writeFileSync(join(spaced, 'a.md'), '# A\n');
  r.preflight = { ok: true, folder: spaced, populated: true };
  r.creationAnswers = [answered({ status: 'pending' })];
  const notReady = reportOf(
    await service({ ...create(true, 0), folder: spaced, workspaceId: 'ws1' }, signal),
  );
  if (notReady.result !== 'created-not-synced') throw new Error('unreachable');
  const { op } = notReady.retry;

  expect(
    await service({ ...op, name: NameSchema.parse(op.name), waitMs: 5_000 }, signal),
  ).toMatchObject({ kind: 'report', report: { result: 'synced' } });
  expect(new Set(r.created.map((entry) => entry.idempotencyKey)).size).toBe(1);
});

test('a consented call that names no workspace does not create a brain once the user is asked about another workspace while its alias is being chosen', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Beta, which everyone in that workspace can open',
  });
  release.resolve();

  expect(await first).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  expect(r.created).toEqual([]);
  expect(r.uploads).toEqual([]);
});

test('when no workspace can take a new brain, the refusal for a brain Cloud already made elsewhere still names the call that finishes it', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  expect(reportOf(await service({ ...create(true, 0), workspaceId: 'ws1' }, signal))).toMatchObject(
    { result: 'created-not-synced' },
  );
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  r.workspaces = [
    { ...ACME, canCreateBrains: false },
    { ...BETA, canCreateBrains: false },
  ];

  const unnamed = await service(create(true), signal);
  expect(unnamed).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (unnamed.kind !== 'refused') throw new Error('unreachable');
  expect(unnamed.message).toContain('call again with ws1 as workspaceId');
  expect(r.uploads).toEqual([]);
});

const askedAboutBetaWhileUnnamedCallCreates = async (
  r: Rig,
  service: ReturnType<typeof rig>['service'],
  waitMs: number,
): Promise<FolderSyncReply> => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  const first = service(create(true, waitMs), signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Beta, which everyone in that workspace can open',
  });
  release.resolve();
  return first;
};

test('a consented call that names no workspace does not upload once the user is asked about another workspace while Cloud makes its brain', async () => {
  const { r, service } = rig();
  const reply = await askedAboutBetaWhileUnnamedCallCreates(r, service, 5_000);

  expect(reply).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  if (reply.kind !== 'refused') throw new Error('unreachable');
  expect(reply.message).toContain('call again with ws1 as workspaceId');
  expect(r.uploads).toEqual([]);
});

test('a consented call that names no workspace hands back no consented retry once the user is asked about another workspace while its brain is still being made', async () => {
  const { r, service } = rig();
  r.creationAnswers = [answered({ status: 'pending' })];

  expect(await askedAboutBetaWhileUnnamedCallCreates(r, service, 0)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.uploads).toEqual([]);
});

test('a consented call that names no workspace does not upload once the user is asked about another workspace while it waits to sync the new brain', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCredential = () => entered.resolve();
  r.credentialGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringCredential = null;
  r.credentialGate = null;
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws2' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  release.resolve();

  const reply = await first;
  expect(r.uploads).toEqual([]);
  if (reply.kind === 'report' && reply.report.result === 'created-not-synced')
    expect(reply.report.retry.op.uploadConsent).toBe(false);
  else expect(reply).toMatchObject({ kind: 'refused' });
});

test('a consented call that names a workspace does not replace the workspace the user was asked about while it was preparing the brain', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  r.creationAnswers = [answered({ status: 'pending' })];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const named = service({ ...create(true, 0), workspaceId: 'ws2' }, signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Acme, which everyone in that workspace can open',
  });
  release.resolve();
  expect(reportOf(await named)).toMatchObject({ result: 'created-not-synced' });

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws2']);
  expect(r.uploads).toEqual([]);
});

test('a first consented call that names no workspace goes on when the user is asked about the same workspace while its alias is being chosen', async () => {
  const { r, service } = rig();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  const first = service(create(true), signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service(create(false), signal)).toMatchObject({
    code: 'upload-consent-required',
    uploadTo: 'a new Cloud brain in the workspace Acme, which everyone in that workspace can open',
  });
  release.resolve();

  expect(await first).toMatchObject({ kind: 'report', report: { result: 'synced' } });
  expect(r.uploads).toEqual([folder]);
});

test('a late refusal for a named workspace does not overwrite the workspace the user was asked about again in the meantime', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringPreview = () => entered.resolve();
  r.previewGate = release.promise;
  r.previewAnswers = [refusedCall('workspace-required', false)];
  const named = service({ ...create(true), workspaceId: 'ws2' }, signal);
  await entered.promise;
  r.duringPreview = null;
  r.previewGate = null;
  expect(await service({ ...create(false), workspaceId: 'ws1' }, signal)).toMatchObject({
    code: 'upload-consent-required',
  });
  release.resolve();
  expect(await named).toMatchObject({ kind: 'refused', code: 'workspace-required' });
  r.workspaces = [ACME];

  expect(await service(create(true), signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1']);
});

test('a late refusal for an earlier creation keeps the pending creation a newer call started for the same folder', async () => {
  const { r, service } = rig();
  r.workspaces = [ACME, BETA];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.duringCreate = () => entered.resolve();
  r.createGate = release.promise;
  r.createAnswers = [answered({ brainId: BRAIN_ID }), refusedCall('cloud-unavailable', true)];
  r.creationAnswers = [answered({ status: 'pending' })];
  const first = service({ ...create(true, 0), workspaceId: 'ws1' }, signal);
  await entered.promise;
  r.duringCreate = null;
  r.createGate = null;
  const newer = reportOf(await service({ ...create(true, 0), workspaceId: 'ws2' }, signal));
  if (newer.result !== 'created-not-synced') throw new Error('unreachable');
  release.resolve();
  expect(await first).toMatchObject({ kind: 'refused', code: 'cloud-unavailable' });

  expect(await service({ ...newer.retry.op, waitMs: 5_000 }, signal)).toMatchObject({
    kind: 'report',
    report: { result: 'synced' },
  });
  expect(r.created.map((entry) => entry.workspaceId)).toEqual(['ws1', 'ws2', 'ws2']);
  expect(r.created[2]?.idempotencyKey).toBe(r.created[1]?.idempotencyKey);
});
