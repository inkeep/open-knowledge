import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import type { SafetyHoldDetail, SafetyHoldKind } from './binding-safety/safety-model.ts';
import type { DaemonEvent } from './events.ts';
import { parseBranchLock } from './git-coverage/branch-lock.ts';
import type { DiscoverGitCoverageOptions } from './git-coverage/discovery.ts';
import {
  createGitFixture,
  type GitFixture,
  installMarkerScript,
  snapshotTree,
} from './git-coverage/git-fixture.test-helper.ts';
import {
  cloudDocumentText,
  leavePushUnconfirmed,
  listCloudDocNames,
} from './harness-fixture.test-helper.ts';
import type { DaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const DEFERRED = 'sync work waits until folder sync resumes';
const UNSENT = 'unsent line\n';
const GIT_HOLDS: readonly SafetyHoldKind[] = [
  'branch-selection-required',
  'branch-mismatch',
  'git-unverified',
  'submodule-unsupported',
];
const CANARY_HOOKS = [
  'pre-commit',
  'post-commit',
  'post-checkout',
  'post-index-change',
  'reference-transaction',
] as const;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface LogLine {
  readonly msg: string | undefined;
  readonly obj: Record<string, unknown>;
}

describe('SyncCoordinator with Git coverage', () => {
  let fixture: GitFixture;
  let available: DiscoverGitCoverageOptions['git'];
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  let lines: LogLine[];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(async () => {
    fixture = createGitFixture('ok-daemon-git-');
    available = { kind: 'available', git: await fixture.trustedGit() };
    folder = fixture.path('folder');
    stateDir = fixture.path('state');
    mkdirSync(folder);
    events = [];
    lines = [];
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    fixture.cleanup();
  });

  const capture = (msg: string | undefined, obj: object): void => {
    lines.push({ msg, obj: obj as Record<string, unknown> });
  };
  const logger: DaemonLogger = {
    debug: (obj, msg) => capture(msg, obj),
    info: (obj, msg) => capture(msg, obj),
    warn: (obj, msg) => capture(msg, obj),
    error: (obj, msg) => capture(msg, obj),
  };

  function deferrals(kind: string, docName?: string): number {
    return lines.filter(
      (line) =>
        line.msg === DEFERRED &&
        line.obj.deferred === kind &&
        (docName === undefined || line.obj.docName === docName),
    ).length;
  }

  async function startCoordinator(prefix: string): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 60_000,
      logger,
      docFilter: (name) => name.includes(prefix),
      onEvent: (event) => events.push(event),
      gitCoverage: { git: available, settleMs: 40, pollMs: 200 },
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function stopCoordinator(coordinator: SyncCoordinator): Promise<void> {
    coordinators.splice(coordinators.indexOf(coordinator), 1);
    await coordinator.stop();
  }

  async function seedServerDoc(docName: string, body: string): Promise<void> {
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  function holdKinds(coordinator: SyncCoordinator): SafetyHoldKind[] {
    return coordinator
      .safetyStatus()
      .holds.map((hold) => hold.kind)
      .sort();
  }

  function holdDetail(
    coordinator: SyncCoordinator,
    kind: SafetyHoldKind,
  ): SafetyHoldDetail | undefined {
    return coordinator.safetyStatus().holds.find((hold) => hold.kind === kind)?.detail;
  }

  async function editInCloud(docName: string, text: string): Promise<void> {
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, text);
    });
    await pollUntil(async () => (await serverText(docName)) === text);
  }

  async function legacyBindingWithUnsentEdit(prefix: string, body: string): Promise<string> {
    const doc = `${prefix}-doc`;
    await seedServerDoc(doc, body);
    const first = await startCoordinator(prefix);
    await first.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => fileText(`${doc}.md`) === body);
    await stopCoordinator(first);

    const raw = new DatabaseSync(join(stateDir, 'custody.db'));
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM binding_git_policy').get()?.n).toBe(0);
      const row = raw
        .prepare('SELECT update_bytes FROM replica WHERE workspace_id = ? AND doc_id = ?')
        .get(`ws-${prefix}`, doc);
      if (row === undefined || !(row.update_bytes instanceof Uint8Array))
        throw new Error('the synced document left no saved replica');
      const replica = new Y.Doc();
      Y.applyUpdate(replica, row.update_bytes);
      replica.getText('source').insert(replica.getText('source').length, UNSENT);
      raw
        .prepare('UPDATE replica SET update_bytes = ? WHERE workspace_id = ? AND doc_id = ?')
        .run(Y.encodeStateAsUpdate(replica), `ws-${prefix}`, doc);
      replica.destroy();
    } finally {
      raw.close();
    }
    leavePushUnconfirmed(stateDir, `ws-${prefix}`, `${doc}.md`);
    return doc;
  }

  test('a plain legacy binding replays its saved unsent edit at start', async () => {
    const prefix = `plain-legacy-${crypto.randomUUID()}`;
    const body = '# Legacy\n\nseeded body\n';
    const doc = await legacyBindingWithUnsentEdit(prefix, body);

    const restarted = await startCoordinator(prefix);
    expect(holdKinds(restarted)).toEqual([]);
    await pollUntil(async () => (await serverText(doc)) === `${body}${UNSENT}`, 30_000);
  }, 120_000);

  function storedLockedRefs(workspaceId: string): Record<string, string> | null {
    const raw = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
    try {
      const row = raw
        .prepare('SELECT policy_json FROM binding_git_policy WHERE workspace_id = ?')
        .get(workspaceId);
      if (row === undefined) return null;
      const policy = parseBranchLock(JSON.parse(String(row.policy_json)))?.policy ?? null;
      return policy === null
        ? null
        : Object.fromEntries(policy.associations.map((a) => [a.coverageRoot, a.branchRef]));
    } finally {
      raw.close();
    }
  }

  test('an existing Git binding without a lock adopts its checked-out branch at restart and replays its unsent edit', async () => {
    const prefix = `git-legacy-${crypto.randomUUID()}`;
    const body = '# Legacy\n\nseeded body\n';
    const doc = await legacyBindingWithUnsentEdit(prefix, body);
    fixture.initRepo(folder, { commit: false });
    fixture.commit(folder, 'adopt the folder');

    const adopted = await startCoordinator(prefix);
    expect(holdKinds(adopted)).toEqual([]);
    expect(storedLockedRefs(`ws-${prefix}`)).toEqual({ '': 'refs/heads/main' });
    await pollUntil(async () => (await serverText(doc)) === `${body}${UNSENT}`, 30_000);
    await pollUntil(() => fileText(`${doc}.md`) === `${body}${UNSENT}`, 30_000);
  }, 120_000);

  test('another branch at the same commit holds the whole binding in both directions, and returning clears only the Git hold', async () => {
    const prefix = `switch-${crypto.randomUUID()}`;
    const outer = `${prefix}-outer`;
    const inner = `repo/${prefix}-inner`;
    const repo = fixture.initRepo(join(folder, 'repo'), { commit: false });
    fixture.commit(repo, 'initial', { [`${prefix}-inner.md`]: '# Inner\n\nfirst\n' });
    writeFileSync(join(folder, `${outer}.md`), '# Outer\n\nfirst\n');

    const coordinator = await startCoordinator(prefix);
    expect(holdKinds(coordinator)).toEqual([]);
    await pollUntil(
      async () =>
        (await serverText(outer)) === '# Outer\n\nfirst\n' &&
        (await serverText(inner)) === '# Inner\n\nfirst\n',
      30_000,
    );

    writeFileSync(join(folder, `${outer}.md`), '# Outer\n\nsynced edit\n');
    await pollUntil(async () => (await serverText(outer)) === '# Outer\n\nsynced edit\n', 30_000);
    await editInCloud(inner, '# Inner\n\nsynced cloud edit\n');
    await coordinator.reconcileServerIndex();
    await pollUntil(() => fileText(`${inner}.md`) === '# Inner\n\nsynced cloud edit\n', 30_000);

    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    await pollUntil(() => holdKinds(coordinator).join() === 'branch-mismatch', 15_000);
    expect(holdDetail(coordinator, 'branch-mismatch')).toMatchObject({
      reason: 'branch-mismatch',
      coverageRoot: 'repo',
      expectedRef: 'refs/heads/main',
      actualRef: 'refs/heads/other',
    });

    const localBefore = deferrals('local-change');
    writeFileSync(join(folder, `${outer}.md`), '# Outer\n\nheld edit\n');
    await pollUntil(() => deferrals('local-change') > localBefore, 15_000);
    const incomingBefore = deferrals('incoming-change', inner);
    await editInCloud(inner, '# Inner\n\nheld cloud edit\n');
    await coordinator.reconcileServerIndex();
    await pollUntil(() => deferrals('incoming-change', inner) > incomingBefore, 15_000);
    expect(await serverText(outer)).toBe('# Outer\n\nsynced edit\n');
    expect(fileText(`${inner}.md`)).toBe('# Inner\n\nsynced cloud edit\n');

    expect(coordinator.safety.raise('access-unavailable', { cause: 'test' })).toBe(true);
    fixture.git(repo, ['checkout', '-q', 'main']);
    await pollUntil(() => holdKinds(coordinator).join() === 'access-unavailable', 15_000);
    await coordinator.reconcileServerIndex();
    expect(await serverText(outer)).toBe('# Outer\n\nsynced edit\n');
    expect(fileText(`${inner}.md`)).toBe('# Inner\n\nsynced cloud edit\n');

    expect(coordinator.safety.clear('access-unavailable')).toBe(true);
    await pollUntil(
      async () =>
        (await serverText(outer)) === '# Outer\n\nheld edit\n' &&
        fileText(`${inner}.md`) === '# Inner\n\nheld cloud edit\n',
      30_000,
    );
  }, 120_000);

  test('git init of a new folder inside a synced plain folder locks its branch and keeps syncing', async () => {
    const prefix = `init-${crypto.randomUUID()}`;
    const before = `${prefix}-before`;
    writeFileSync(join(folder, `${before}.md`), '# Before\n');
    const coordinator = await startCoordinator(prefix);
    expect(holdKinds(coordinator)).toEqual([]);
    await pollUntil(async () => (await serverText(before)) === '# Before\n', 30_000);

    fixture.initRepo(join(folder, 'sub'), { commit: false });
    await coordinator.rescan();
    await pollUntil(() => coordinator.safetyStatus().phase === 'ready', 15_000);
    expect(holdKinds(coordinator)).toEqual([]);

    writeFileSync(join(folder, 'sub', `${prefix}-after.md`), '# After\n');
    await pollUntil(async () => (await serverText(`sub/${prefix}-after`)) === '# After\n', 30_000);
  }, 120_000);

  test('a commit on the selected branch is checked and keeps syncing', async () => {
    const prefix = `commit-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    fixture.initRepo(folder, { commit: false });
    fixture.commit(folder, 'initial', { [`${doc}.md`]: '# Doc\n' });
    const coordinator = await startCoordinator(prefix);
    await pollUntil(async () => (await serverText(doc)) === '# Doc\n', 30_000);

    const mark = events.length;
    fixture.commit(folder, 'second', { [`${prefix}-added.md`]: '# Added\n' });
    await pollUntil(
      () =>
        events.slice(mark).some((event) => event.kind === 'safety' && event.phase === 'checking'),
      15_000,
    );
    await pollUntil(async () => (await serverText(`${prefix}-added`)) === '# Added\n', 30_000);
    writeFileSync(join(folder, `${doc}.md`), '# Doc\n\nafter the commit\n');
    await pollUntil(async () => (await serverText(doc)) === '# Doc\n\nafter the commit\n', 30_000);
    const gitHolds = events
      .slice(mark)
      .flatMap((event) => (event.kind === 'safety' ? event.holds : []))
      .filter((hold) => GIT_HOLDS.includes(hold.kind));
    expect(gitHolds).toEqual([]);
    expect(coordinator.safetyStatus().phase).toBe('ready');
  }, 120_000);

  test('checking, confirming and following Git changes nothing in Git and runs no repository hook', async () => {
    const prefix = `canary-${crypto.randomUUID()}`;
    const doc = `${prefix}-doc`;
    fixture.initRepo(folder, { commit: false });
    fixture.commit(folder, 'initial', { [`${doc}.md`]: '# Canary\n' });
    const markers = fixture.path('markers');
    mkdirSync(markers);
    for (const hook of CANARY_HOOKS)
      installMarkerScript(join(folder, '.git', 'hooks', hook), join(markers, 'hooks'));
    const fsmonitor = fixture.path('scripts', 'fsmonitor.sh');
    installMarkerScript(fsmonitor, join(markers, 'fsmonitor'));
    fixture.git(folder, ['config', 'core.fsmonitor', fsmonitor]);
    writeFileSync(join(folder, '.git', `${prefix}-gitstate.md`), '# Git\n\nvcs internals\n');
    const before = snapshotTree(join(folder, '.git'));

    const coordinator = await startCoordinator(prefix);
    expect(holdKinds(coordinator)).toEqual([]);
    await coordinator.releaseSettled;
    await coordinator.settled;
    await pollUntil(async () => (await serverText(doc)) === '# Canary\n', 30_000);
    await editInCloud(doc, '# Canary\n\nfrom the cloud\n');
    await coordinator.reconcileServerIndex();
    await pollUntil(
      () => fileText(`${doc}.md`) === '# Canary\n\nfrom the cloud\n',
      30_000,
      100,
      `${doc} to land`,
    );
    expect((await coordinator.gitCoverage()).ok).toBe(true);
    await coordinator.rescan();

    expect(snapshotTree(join(folder, '.git'))).toEqual(before);
    expect(readdirSync(markers)).toEqual([]);
    expect(getServerState(server, `.git/${prefix}-gitstate`)).toBeNull();
    expect(await listCloudDocNames(server.baseUrl)).not.toContain(`.git/${prefix}-gitstate`);

    fixture.git(folder, ['commit', '-q', '--allow-empty', '-m', 'control']);
    expect(readdirSync(markers).sort()).toEqual(['fsmonitor', 'hooks']);
  }, 120_000);
});
