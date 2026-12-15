import type { CloudFolderSafety } from '@inkeep/openknowledge-core/desktop-bridge';
import { serveMethodRelay } from '@inkeep/openknowledge-core/server';
import { describe, expect, test, vi } from 'vitest';
import { createAssetHandoffQueue } from './asset-handoffs.ts';
import type { RetiredCloudFolderBinding } from './binding-retirement.ts';
import type { CloudCredential } from './credential.ts';
import {
  type CloudFolderBinding,
  createFolderBindingManager,
  type FolderBindingManagerDeps,
} from './folder-bindings.ts';
import { folderRelayArgsValid } from './folder-git-coverage.ts';
import type { FolderHostOutgoingMessage } from './folder-host.ts';
import { createRemoteFolderBindingManager, RELAYED_FOLDER_METHODS } from './remote.ts';
import { stagingRootFor } from './staging-roots.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const NOTES = '/Users/me/Documents/Notes';
const REVISION = 'b'.repeat(64);
const SESSION: CloudCredential = { mode: 'session', cookieName: 'ok', token: 't', expiresAt: 0 };
const EXPECT = { bindingId: 'binding-1', generation: 5 };
const EXACT = { ...EXPECT, reviewId: 'review-1', revision: REVISION };

interface SentCommand {
  readonly type: 'command';
  readonly id: string;
  readonly command: { readonly kind: string } & Record<string, unknown>;
}

class FakeHost {
  readonly received: unknown[] = [];
  #onMessage: ((message: unknown) => void) | null = null;

  postMessage(message: unknown): void {
    this.received.push(message);
  }

  on(event: 'message' | 'exit', cb: (arg: never) => void): void {
    if (event === 'message') this.#onMessage = cb as (message: unknown) => void;
  }

  kill(): boolean {
    return true;
  }

  send(message: FolderHostOutgoingMessage): void {
    this.#onMessage?.(message);
  }

  commands(kind: string): SentCommand[] {
    return this.received.filter(
      (message): message is SentCommand =>
        (message as SentCommand).type === 'command' &&
        (message as SentCommand).command.kind === kind,
    );
  }
}

function safety(generation: number, holds: CloudFolderSafety['holds'] = []): CloudFolderSafety {
  return { bindingId: 'binding-1', generation, phase: 'paused', holds, rescanRequired: false };
}

const REVIEW_HOLD = { kind: 'bulk-review-required', since: 1, detail: {} };

const COUNTS = {
  affected: 2,
  deleted: 1,
  byClass: { additions: 1, edits: 0, renames: 0, deletions: 1 },
  byLane: {
    document: { additions: 1, edits: 0, renames: 0, deletions: 1 },
    asset: { additions: 0, edits: 0, renames: 0, deletions: 0 },
  },
  relatedEdits: 0,
  outsideBinding: 0,
  operations: 2,
  stagedChoices: 0,
  localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
};

const SUMMARY = {
  reviewId: 'review-1',
  revision: REVISION,
  sequence: 1,
  createdAtMs: 10,
  detectorVersion: 1,
  counts: COUNTS,
  classification: { reviewRequired: true, edited: 0 },
  zeroChange: false,
  dependenciesPending: false,
  keptPausedAtMs: null,
  stale: false,
};

function makeManager(overrides: Partial<FolderBindingManagerDeps> = {}) {
  const hosts: FakeHost[] = [];
  const bindings: CloudFolderBinding[] = [];
  const retired: RetiredCloudFolderBinding[] = [];
  const createdDirs = new Set<string>();
  let clock = 1000;
  const deps: FolderBindingManagerDeps = {
    promptFolder: async () => NOTES,
    folderState: () => 'exists-empty',
    discoverBrainRoot: async () => 'outside-project',
    realpath: (folder) => folder,
    probeContentFolderPublication: async () => {},
    mkdir: (path) => {
      createdDirs.add(path);
    },
    statKind: () => 'directory',
    custodyState: async (_brainUrl, chosen) =>
      createdDirs.has(`/state/${encodeURIComponent(chosen)}`) ? 'present' : 'absent',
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
    currentPrincipal: () => 'principal-a',
    signInWithoutWindow: async () => 'unreachable',
    reportCredentialRejected: () => {},
    onAuthState: () => () => {},
    onNetworkUp: () => () => {},
    openPath: async () => '',
    loadBindings: () => bindings,
    persistBinding: (binding) => {
      bindings.splice(0, bindings.length, { ...binding });
    },
    forgetBinding: () => {
      bindings.splice(0, bindings.length);
    },
    persistUndrained: () => {},
    defaultFolderParent: () => '/Users/me/Documents',
    stagingRoots: {
      locate: (brainUrl, principalId) => stagingRootFor('/staging', brainUrl, principalId),
      record: () => {},
      recorded: () => false,
      forget: () => {},
      list: () => [],
    },
    handoffs: createAssetHandoffQueue({
      load: () => ({}),
      save: () => {},
      logger: { warn: () => {} },
    }),
    now: () => {
      clock += 1;
      return clock;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    shutdownTimeoutMs: 1,
    retiredBindings: {
      list: () => retired,
      retire: (record) => {
        retired.push(record);
      },
      forget: () => {},
    },
    disableCustody: async () => 'held',
    reenableCustody: async () => 'not-held',
    ...overrides,
  };
  return { manager: createFolderBindingManager(deps), hosts };
}

async function bound(overrides: Partial<FolderBindingManagerDeps> = {}) {
  const made = makeManager(overrides);
  expect(await made.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder: NOTES });
  const host = await vi.waitFor(() => {
    const forked = made.hosts[0];
    if (forked === undefined) throw new Error('no folder host was forked');
    return forked;
  });
  host.send({ type: 'ready' });
  host.send({ type: 'event', event: { kind: 'server-index', total: 1 } });
  return { ...made, host };
}

async function sent(host: FakeHost, kind: string, count = 1): Promise<SentCommand> {
  return vi.waitFor(() => {
    const found = host.commands(kind)[count - 1];
    if (found === undefined) throw new Error(`waiting for ${kind} #${count}`);
    return found;
  });
}

function answer(host: FakeHost, command: SentCommand, result: unknown): void {
  host.send({ type: 'command-result', id: command.id, ok: true, result });
}

describe('review commands relayed by the binding manager', () => {
  test('each review command reaches the folder host with the binding, generation and exact review identifiers', async () => {
    const { manager, host } = await bound();
    const cases: [Promise<unknown>, string, Record<string, unknown>, unknown][] = [
      [
        manager.reviewStatus(URL_A, EXPECT),
        'review-status',
        { bindingId: 'binding-1', expectedGeneration: 5 },
        {
          ok: true,
          status: safety(5, [REVIEW_HOLD]),
          review: SUMMARY,
          freshness: { checked: false, why: 'settling' },
          settling: null,
          history: [],
        },
      ],
      [
        manager.reviewPage(URL_A, { ...EXPECT, revision: REVISION, cursor: `${REVISION}:5` }),
        'review-page',
        {
          bindingId: 'binding-1',
          expectedGeneration: 5,
          revision: REVISION,
          cursor: `${REVISION}:5`,
        },
        { ok: false, reason: 'stale-cursor', message: 'start again', status: safety(5) },
      ],
      [
        manager.reviewRefresh(URL_A, EXPECT),
        'review-refresh',
        { bindingId: 'binding-1', expectedGeneration: 5 },
        { ok: false, reason: 'settling', message: 'still changing', status: safety(5) },
      ],
      [
        manager.reviewKeepPaused(URL_A, EXPECT),
        'review-keep-paused',
        { bindingId: 'binding-1', expectedGeneration: 5 },
        { ok: true, status: safety(5), review: SUMMARY, keptPausedAtMs: 99 },
      ],
      [
        manager.reviewResume(URL_A, EXACT),
        'review-resume',
        { bindingId: 'binding-1', expectedGeneration: 5, reviewId: 'review-1', revision: REVISION },
        { ok: false, reason: 'not-zero-change', message: 'apply them', status: safety(5) },
      ],
      [
        manager.reviewApprove(URL_A, EXACT),
        'review-approve',
        { bindingId: 'binding-1', expectedGeneration: 5, reviewId: 'review-1', revision: REVISION },
        {
          ok: false,
          reason: 'upgrade-required',
          message: 'the cloud cannot apply these reviewed changes yet',
          status: safety(5, [REVIEW_HOLD]),
          review: SUMMARY,
          missingVariants: ['document_delete'],
        },
      ],
      [
        manager.reviewItemContent(URL_A, { ...EXACT, itemKey: 'op-1' }),
        'review-item-content',
        {
          bindingId: 'binding-1',
          expectedGeneration: 5,
          reviewId: 'review-1',
          revision: REVISION,
          itemKey: 'op-1',
        },
        { ok: true, local: { kind: 'document', text: 'new' }, cloud: { kind: 'absent' } },
      ],
      [
        manager.stageConflictChoice(URL_A, {
          ...EXPECT,
          conflictId: 'notes/plan',
          conflictRevision: 'r9',
          strategy: 'content',
          manualContent: '# merged',
        }),
        'stage-conflict-choice',
        {
          bindingId: 'binding-1',
          expectedGeneration: 5,
          conflictId: 'notes/plan',
          conflictRevision: 'r9',
          strategy: 'content',
          manualContent: '# merged',
        },
        {
          ok: true,
          status: safety(6, [REVIEW_HOLD]),
          staged: { conflictId: 'notes/plan', strategy: 'content', stagedAtMs: 7 },
        },
      ],
      [
        manager.unstageConflictChoice(URL_A, { ...EXPECT, conflictId: 'notes/plan' }),
        'unstage-conflict-choice',
        { bindingId: 'binding-1', expectedGeneration: 5, conflictId: 'notes/plan' },
        { ok: true, status: safety(7, [REVIEW_HOLD]) },
      ],
    ];
    const results: unknown[] = [];
    for (const [call, kind, fields, result] of cases) {
      const command = await sent(host, kind);
      expect(command.command).toEqual({ kind, ...fields });
      answer(host, command, result);
      results.push(await call);
    }
    expect(results).toMatchObject([
      {
        ok: true,
        review: { reviewId: 'review-1' },
        freshness: { checked: false, why: 'settling' },
      },
      { ok: false, reason: 'stale-cursor' },
      { ok: false, reason: 'settling' },
      { ok: true, keptPausedAtMs: 99 },
      { ok: false, reason: 'not-zero-change' },
      { ok: false, reason: 'upgrade-required', missingVariants: ['document_delete'] },
      { ok: true, local: { kind: 'document', text: 'new' }, cloud: { kind: 'absent' } },
      { ok: true, staged: { conflictId: 'notes/plan', strategy: 'content', stagedAtMs: 7 } },
      { ok: true, staged: null },
    ]);
    expect(manager.getState(URL_A)?.safety?.generation).toBe(7);
  });

  test('a malformed or unbound request is refused without reaching the folder host, while a valid one does reach it', async () => {
    const { manager, host } = await bound();
    await expect(
      manager.reviewApprove(URL_A, { ...EXACT, revision: 'latest' }),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid-request' });
    await expect(
      manager.stageConflictChoice(URL_A, {
        ...EXPECT,
        conflictId: 'notes/plan',
        conflictRevision: 'r9',
        strategy: 'mine',
        manualContent: 'smuggled',
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid-request' });
    await expect(
      manager.reviewItemContent(URL_A, { ...EXACT, itemKey: '' }),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid-request' });
    await expect(
      manager.reviewStatus('https://cloud.example/projects/other', EXPECT),
    ).resolves.toMatchObject({ ok: false, reason: 'not-bound' });
    expect(host.received.filter((message) => (message as SentCommand).type === 'command')).toEqual(
      [],
    );

    const approve = manager.reviewApprove(URL_A, EXACT);
    answer(host, await sent(host, 'review-approve'), {
      ok: true,
      status: safety(6),
      review: null,
    });
    await expect(approve).resolves.toMatchObject({ ok: true, review: null });
  });

  test('the folder host refusing a command it cannot read answers invalid-request with the known status', async () => {
    const { manager, host } = await bound();
    host.send({ type: 'event', event: { kind: 'safety', ...safety(5, [REVIEW_HOLD]) } });
    const staged = manager.stageConflictChoice(URL_A, {
      ...EXPECT,
      conflictId: 'notes/plan',
      conflictRevision: 'r9',
      strategy: 'cloud',
    });
    const command = await sent(host, 'stage-conflict-choice');
    host.send({ type: 'command-result', id: command.id, ok: false, error: 'invalid-command' });
    await expect(staged).resolves.toMatchObject({
      ok: false,
      reason: 'invalid-request',
      status: { generation: 5 },
    });
  });

  test('a review command the folder host does not answer in time reads as busy, but an approval waits much longer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { manager, host } = await bound({ commandTimeoutMs: 1000 });
      const status = manager.reviewStatus(URL_A, EXPECT);
      const approve = manager.reviewApprove(URL_A, EXACT);
      await sent(host, 'review-status');
      const approval = await sent(host, 'review-approve');
      await vi.advanceTimersByTimeAsync(1001);
      await expect(status).resolves.toMatchObject({ ok: false, reason: 'busy' });
      let settled = false;
      void approve.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      answer(host, approval, { ok: true, status: safety(6), review: null });
      await expect(approve).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a resolve held for safety comes back as held-stage-instead so the app can offer to stage it', async () => {
    const { manager, host } = await bound();
    const resolve = manager.resolveDoc(URL_A, 'notes/plan', { strategy: 'cloud' }, 'r9');
    const command = await sent(host, 'resolve-doc');
    answer(host, command, {
      ok: false,
      reason: 'held-stage-instead',
      message: 'folder sync is paused',
    });
    await expect(resolve).resolves.toEqual({
      ok: false,
      reason: 'held-stage-instead',
      message: 'folder sync is paused',
    });
  });
});

describe('the safety event in the folder state', () => {
  test('settling, review, pending outcomes and outcome categories reach the folder state and survive a command status', async () => {
    const { manager, host } = await bound();
    const settling = {
      phase: 'settling',
      generation: 3,
      outboundOpen: false,
      waitingSinceMs: 500,
      activePath: 'notes/busy.md',
      pendingRelevance: 1,
      rescanRequired: false,
      hintCount: 2,
    };
    const review = {
      reviewId: 'review-1',
      revision: REVISION,
      sequence: 1,
      counts: COUNTS,
      stale: false,
      zeroChange: false,
    };
    const outcomes = { applied: 10, refused: 1, checking: 1, notAttempted: 8, interrupted: true };
    host.send({
      type: 'event',
      event: {
        kind: 'safety',
        ...safety(5, [REVIEW_HOLD]),
        settling,
        review,
        pendingOutcomeCount: 1,
        outcomes,
      } as never,
    });
    expect(manager.getState(URL_A)?.safety).toEqual({
      ...safety(5, [REVIEW_HOLD]),
      settling,
      review,
      pendingOutcomeCount: 1,
      outcomes,
    });

    const keep = manager.reviewKeepPaused(URL_A, EXPECT);
    answer(host, await sent(host, 'review-keep-paused'), {
      ok: true,
      status: safety(6, [REVIEW_HOLD]),
      review: SUMMARY,
      keptPausedAtMs: 4,
    });
    await keep;
    expect(manager.getState(URL_A)?.safety).toMatchObject({
      generation: 6,
      review,
      outcomes,
      pendingOutcomeCount: 1,
    });
  });
});

describe('the Desktop relay path to the binding manager', () => {
  test('a remote manager reaches the real manager through the host relay and its argument check, and the folder host answers in contract shape', async () => {
    const { manager, host } = await bound();
    const relay = serveMethodRelay(manager, RELAYED_FOLDER_METHODS);
    const connection = { client: 'app' } as never;
    const remote = createRemoteFolderBindingManager({
      request: async (kind, params) => {
        expect(kind).toBe('folder');
        if (!folderRelayArgsValid(params.method, params.args))
          throw Object.assign(new Error('invalid arguments'), { code: 'bad-request' });
        return relay(params, connection);
      },
      subscribe: () => () => {},
      roots: {
        loadBindings: () => [],
        currentPrincipal: () => null,
        currentCredential: () => null,
        stagingRoots: {
          locate: (brainUrl, principalId) => stagingRootFor('/staging', brainUrl, principalId),
          record: () => {},
          recorded: () => false,
          forget: () => {},
          list: () => [],
        },
        realpath: (folder) => folder,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      },
    });

    const pageRead = remote.reviewPage(URL_A, { ...EXPECT, revision: REVISION, cursor: null });
    const pageCommand = await sent(host, 'review-page');
    expect(pageCommand.command).toEqual({
      kind: 'review-page',
      bindingId: 'binding-1',
      expectedGeneration: 5,
      revision: REVISION,
      cursor: null,
    });
    answer(host, pageCommand, {
      ok: true,
      status: safety(5, [REVIEW_HOLD]),
      review: SUMMARY,
      page: {
        format: 'ok-folder-review-page/1',
        revision: REVISION,
        header: {
          format: 'ok-folder-review/1',
          reviewId: 'review-1',
          revision: REVISION,
          sequence: 1,
          counts: COUNTS,
          totals: { operations: 2, stagedChoices: 0, localEffects: 0 },
          createdAtMs: 10,
        },
        start: 0,
        entries: [
          {
            kind: 'operation',
            value: {
              operationId: 'op-1',
              entity: 'e1',
              kind: 'delete',
              lane: 'document',
              itemId: 'item-1',
              sourcePath: 'old.md',
              destinationPath: null,
              local: { path: 'old.md', presence: { kind: 'absent' } },
              intendedDigest: null,
              expectedCloud: [{ kind: 'version', itemId: 'item-1', version: 'v3' }],
              dependsOn: [],
              derived: false,
              outsideBinding: false,
              conflictId: null,
            },
          },
        ],
        next: `${REVISION}:1`,
        complete: false,
      },
    });
    await expect(pageRead).resolves.toMatchObject({
      ok: true,
      page: {
        complete: false,
        next: `${REVISION}:1`,
        entries: [
          { kind: 'operation', value: { kind: 'delete', sourcePath: 'old.md', itemId: 'item-1' } },
        ],
      },
    });

    const stage = remote.stageConflictChoice(URL_A, {
      ...EXPECT,
      conflictId: 'notes/plan',
      conflictRevision: 'r9',
      strategy: 'cloud',
    });
    answer(host, await sent(host, 'stage-conflict-choice'), {
      ok: false,
      reason: 'not-held',
      message: 'no safety hold is active',
      status: safety(5),
    });
    await expect(stage).resolves.toMatchObject({ ok: false, reason: 'not-held' });

    await expect(remote.reviewApprove(URL_A, { ...EXACT, reviewId: '' })).rejects.toMatchObject({
      code: 'bad-request',
    });
    expect(host.commands('review-approve')).toEqual([]);
  });
});
