import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CLOUD_DOCUMENT_MAX_BYTES } from '@inkeep/openknowledge-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { bindingActor } from './asset-lane.ts';
import { CustodyStore } from './custody-store.ts';
import { bindGuardedDoc } from './doc-connection.ts';
import type { FailureInjector } from './failure-classes.ts';
import {
  cloudDocumentsAbsent,
  cloudDocumentsMatch,
  cloudDocumentText,
  transportToHostWithoutUploads,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { isPublicationArtifactOf } from './publication-artifact.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('initial folder scan at first bind', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-scan-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-scan-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('scan-e2e', { level: 'silent' });

  async function startCoordinator(
    docPrefix: string,
    intervals: {
      readonly reconcileIntervalMs?: number;
      readonly inventoryIntervalMs?: number;
    } = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      ...intervals,
      folder,
      serverUrl: server.baseUrl,
      transport: transportToHostWithoutUploads(),
      workspaceId: `ws-${docPrefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(docPrefix),
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  test('files seeded before bind sync without being touched', async () => {
    const prefix = `scanseed-${crypto.randomUUID().slice(0, 8)}`;
    const docs = new Map<string, string>([
      [`${prefix}-top`, '# Top\n\npre-existing\n'],
      [`${prefix}-nested/inner`, '# Inner\n\nnested pre-existing\n'],
      [`${prefix}-nested/deep/leaf`, '# Leaf\n\ndeep pre-existing\n'],
      [
        `.agents/skills/${prefix}/SKILL`,
        `---\nname: ${prefix}\ndescription: Test project skill\n---\n\n# Skill\n`,
      ],
    ]);
    mkdirSync(join(folder, `${prefix}-nested/deep`), { recursive: true });
    for (const [name, body] of docs) {
      mkdirSync(dirname(join(folder, `${name}.md`)), { recursive: true });
      writeFileSync(join(folder, `${name}.md`), body, 'utf-8');
    }
    writeFileSync(join(folder, `${prefix}-skip.png`), 'not markdown', 'utf-8');
    const noise = new Map<string, string>([
      [`node_modules/${prefix}-dep/README`, '# Dep\n\nvendored readme\n'],
      [`dist/${prefix}-built`, '# Built\n\ngenerated output\n'],
    ]);
    for (const [rel, body] of noise) {
      mkdirSync(join(folder, rel, '..'), { recursive: true });
      writeFileSync(join(folder, `${rel}.md`), body, 'utf-8');
    }

    const coordinator = await startCoordinator(prefix);
    await coordinator.initialScanSettled;
    await pollUntil(() => cloudDocumentsMatch(server.baseUrl, docs), 30_000);
    expect(getServerState(server, `${prefix}-skip.png`)).toBeNull();
    for (const rel of noise.keys()) {
      expect(getServerState(server, rel), rel).toBeNull();
    }

    const edited = '# Top\n\nedited after the scan\n';
    writeFileSync(join(folder, `${prefix}-top.md`), edited, 'utf-8');
    await pollUntil(async () => (await serverText(`${prefix}-top`)) === edited, 20_000);

    const editedSkill = `---\nname: ${prefix}\ndescription: Test project skill\n---\n\n# Edited skill\n`;
    writeFileSync(join(folder, `.agents/skills/${prefix}/SKILL.md`), editedSkill, 'utf-8');
    await pollUntil(
      async () => (await serverText(`.agents/skills/${prefix}/SKILL`)) === editedSkill,
      20_000,
    );

    const laterSkill = `${prefix}-later`;
    const laterBody = `---\nname: ${laterSkill}\ndescription: Added after bind\n---\n\n# Later skill\n`;
    mkdirSync(join(folder, `.agents/skills/${laterSkill}`), { recursive: true });
    writeFileSync(join(folder, `.agents/skills/${laterSkill}/SKILL.md`), laterBody, 'utf-8');
    await coordinator.reconcileServerIndex();
    await pollUntil(
      async () => (await serverText(`.agents/skills/${laterSkill}/SKILL`)) === laterBody,
      20_000,
    );
  }, 120_000);

  test('a seeded folder spanning several scan chunks syncs completely', async () => {
    const prefix = `scanchunk-${crypto.randomUUID().slice(0, 8)}`;
    const docs = new Map<string, string>();
    for (let i = 0; i < 10; i++) {
      const name = `${prefix}-${String(i).padStart(2, '0')}`;
      const body = `# Doc ${i}\n\nseeded before bind\n`;
      docs.set(name, body);
      writeFileSync(join(folder, `${name}.md`), body, 'utf-8');
    }

    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      transport: transportToHostWithoutUploads(),
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      initialScanChunk: 3,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    await pollUntil(() => cloudDocumentsMatch(server.baseUrl, docs), 60_000);
    expect(await cloudDocumentsAbsent(server.baseUrl, docs.keys())).toEqual([]);
  }, 120_000);

  test('a stop during the initial scan waits for one operation and the next start syncs the rest', async () => {
    const prefix = `scanstop-${crypto.randomUUID().slice(0, 8)}`;
    const docs = new Map<string, string>();
    for (let i = 0; i < 30; i++) {
      const name = `${prefix}-${String(i).padStart(2, '0')}`;
      const body = `# Doc ${i}\n\nseeded before bind\n`;
      docs.set(name, body);
      writeFileSync(join(folder, `${name}.md`), body, 'utf-8');
    }

    let coordinator: SyncCoordinator | undefined;
    let stopping: Promise<void> | undefined;
    let operationsAfterStop = 0;
    const failureInjector: FailureInjector = (site) => {
      if (site !== 'batch-op') return null;
      if (stopping !== undefined) operationsAfterStop++;
      else if (coordinator !== undefined) stopping = coordinator.stop();
      return null;
    };
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      transport: transportToHostWithoutUploads(),
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      initialScanChunk: 100,
      failureInjector,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
    });
    coordinators.push(coordinator);
    await pollUntil(() => stopping !== undefined, 30_000);
    await stopping;
    expect(operationsAfterStop).toBe(0);
    expect((await cloudDocumentsAbsent(server.baseUrl, docs.keys())).length).toBeGreaterThan(0);

    const restarted = await startCoordinator(prefix);
    await restarted.initialScanSettled;
    await pollUntil(() => cloudDocumentsMatch(server.baseUrl, docs), 60_000);
  }, 120_000);

  test('restart recovery stays inside the resident binding budget', async () => {
    const prefix = `scanrestart-${crypto.randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(folder, `${prefix}-${i}.md`), `# ${i}\n`, 'utf-8');
    }
    const config = {
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      transport: transportToHostWithoutUploads(),
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      maxResidentBindings: 3,
      logger: silent,
      docFilter: (name: string) => name.startsWith(prefix),
    } as const;

    const first = await SyncCoordinator.start(config);
    coordinators.push(first);
    await first.initialScanSettled;
    await first.stop();
    coordinators.splice(coordinators.indexOf(first), 1);

    const second = await SyncCoordinator.start(config);
    coordinators.push(second);
    await second.initialScanSettled;
    expect(second.residentBindingCount).toBeLessThanOrEqual(3);
    await pollUntil(
      () =>
        cloudDocumentsMatch(
          server.baseUrl,
          Array.from({ length: 20 }, (_, i) => [`${prefix}-${i}`, `# ${i}\n`] as const),
        ),
      30_000,
    );

    const evictedDoc = `${prefix}-19`;
    const remote = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      docName: evictedDoc,
      path: `${evictedDoc}.md`,
    });
    remote.transactSource((source) => {
      source.delete(0, source.length);
      source.insert(0, '# Remote edit\n');
    });
    await remote.waitForIdle(15_000);
    remote.destroy();
    for (let attempt = 0; attempt < 5; attempt++) {
      await second.reconcileServerIndex();
      if (readFileSync(join(folder, `${evictedDoc}.md`), 'utf-8') === '# Remote edit\n') break;
    }
    expect(readFileSync(join(folder, `${evictedDoc}.md`), 'utf-8')).toBe('# Remote edit\n');
    expect(second.residentBindingCount).toBeLessThanOrEqual(3);
  }, 120_000);

  test('an oversized document stays unchanged on disk, creates no page and goes to the file lane', async () => {
    const prefix = `scantoolarge-${crypto.randomUUID().slice(0, 8)}`;
    const docName = `${prefix}-doc`;
    const relPath = `${docName}.md`;
    const body = 'x'.repeat(CLOUD_DOCUMENT_MAX_BYTES + 1);
    const path = join(folder, relPath);
    writeFileSync(path, body, 'utf-8');

    const coordinator = await startCoordinator(prefix, {
      reconcileIntervalMs: 100,
      inventoryIntervalMs: 100,
    });
    await coordinator.initialScanSettled;
    await pollUntil(() => uploadRowAt(`ws-${prefix}`, relPath), 20_000);

    expect(getServerState(server, docName)).toBeNull();
    expect(readFileSync(path, 'utf-8')).toBe(body);
    expect(coordinator.stuckDocs().filter((row) => row.relPath === relPath)).toEqual([]);
  }, 120_000);

  function uploadRowAt(workspaceId: string, relPath: string): boolean {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return custody.assets.uploads(workspaceId).some((row) => row.relPath === relPath);
    } finally {
      custody.close();
    }
  }

  test('a first-bind collision with differing bytes moves the local file to a conflict copy that syncs as a file, and never clobbers either side', async () => {
    const prefix = `scanclash-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    const serverBody = '# Server\n\nthe server had this first\n';
    const localBody = '# Local\n\nthe folder had this first\n';
    writeFileSync(join(server.contentDir, `${doc}.md`), serverBody, 'utf-8');
    writeFileSync(join(folder, `${doc}.md`), localBody, 'utf-8');

    const coordinator = await startCoordinator(prefix, {
      reconcileIntervalMs: 2_000,
      inventoryIntervalMs: 100,
    });
    await coordinator.initialScanSettled;

    const copyName = new RegExp(
      `^${doc}\\.md\\.sync-conflict-\\d{8}-\\d{6}-${bindingActor(realpathSync(stateDir))}$`,
    );
    await pollUntil(() => readdirSync(folder).some((f) => copyName.test(f)), 30_000);
    const copy = readdirSync(folder).find((f) => copyName.test(f)) as string;
    expect(readFileSync(join(folder, copy), 'utf-8')).toBe(localBody);

    expect(readFileSync(join(server.contentDir, `${doc}.md`), 'utf-8')).toBe(serverBody);
    await pollUntil(
      () =>
        existsSync(join(folder, `${doc}.md`)) &&
        readFileSync(join(folder, `${doc}.md`), 'utf-8') === serverBody,
      30_000,
    );
    await pollUntil(() => uploadRowAt(`ws-${prefix}`, copy), 20_000);
    expect(
      readdirSync(folder)
        .filter(
          (f) =>
            f.startsWith(doc) ||
            isPublicationArtifactOf(f, `${doc}.md`) ||
            isPublicationArtifactOf(f, copy),
        )
        .sort(),
    ).toEqual([`${doc}.md`, copy].sort());
    expect(readdirSync(server.contentDir).filter((f) => f.startsWith(doc))).toEqual([`${doc}.md`]);
    expect(getServerState(server, copy)).toBeNull();

    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const notices = custody.readNotices(`ws-${prefix}`);
      const collision = notices.find((n) => n.doc === doc);
      expect(collision, JSON.stringify(notices)).toBeDefined();
      expect(collision?.reason).toBe('create-collision-suffixed');
      expect(collision?.detail).toBe(copy);
      expect(custody.findMappingByPath(`ws-${prefix}`, copy)).toBeNull();
    } finally {
      custody.close();
    }
  }, 120_000);

  test('a first-bind collision with identical bytes adopts the existing doc', async () => {
    const prefix = `scanadopt-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    const body = '# Same\n\nidentical on both sides\n';
    writeFileSync(join(server.contentDir, `${doc}.md`), body, 'utf-8');
    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');

    const coordinator = await startCoordinator(prefix);
    await coordinator.initialScanSettled;

    await pollUntil(async () => (await serverText(doc)) === body, 30_000);
    expect(
      readdirSync(folder).filter(
        (f) => f.startsWith(`${prefix}-doc`) || isPublicationArtifactOf(f, `${doc}.md`),
      ),
    ).toHaveLength(1);
    const edited = '# Same\n\nedited through the adopted binding\n';
    writeFileSync(join(folder, `${doc}.md`), edited, 'utf-8');
    await pollUntil(async () => (await serverText(doc)) === edited, 20_000);
  }, 120_000);

  test('a second bind over settled state is a no-op scan', async () => {
    const prefix = `scanagain-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    const body = '# Again\n\nsettled content\n';
    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');

    const first = await startCoordinator(prefix);
    await first.initialScanSettled;
    await pollUntil(async () => (await serverText(doc)) === body, 30_000);
    await first.stop();
    coordinators.splice(coordinators.indexOf(first), 1);

    const second = await startCoordinator(prefix);
    await second.initialScanSettled;
    await pollUntil(async () => (await serverText(doc)) === body, 30_000);
    expect(
      readdirSync(folder).filter(
        (f) => f.startsWith(`${prefix}-doc`) || isPublicationArtifactOf(f, `${doc}.md`),
      ),
    ).toHaveLength(1);
    expect(readFileSync(join(folder, `${doc}.md`), 'utf-8')).toBe(body);
  }, 120_000);

  test('two local files naming one cloud doc keep one owner, and the later claimant moves to a conflict copy that syncs as a file', async () => {
    const prefix = `scanpair-${crypto.randomUUID().slice(0, 8)}`;
    const notes = `${prefix}-notes`;
    const body = 'plain notes\n';
    writeFileSync(join(folder, `${notes}.md`), body, 'utf-8');
    writeFileSync(join(folder, `${notes}.mdx`), body, 'utf-8');

    const coordinator = await startCoordinator(prefix, {
      reconcileIntervalMs: 100,
      inventoryIntervalMs: 100,
    });
    await coordinator.initialScanSettled;
    await pollUntil(async () => (await serverText(notes)) === body, 30_000);
    const copyName = new RegExp(
      `^${notes}\\.mdx?\\.sync-conflict-\\d{8}-\\d{6}-${bindingActor(realpathSync(stateDir))}$`,
    );
    await pollUntil(() => readdirSync(folder).some((f) => copyName.test(f)), 30_000);
    const copy = readdirSync(folder).find((f) => copyName.test(f)) as string;
    const moved = copy.slice(0, copy.indexOf('.sync-conflict-'));
    const kept = moved === `${notes}.md` ? `${notes}.mdx` : `${notes}.md`;
    await pollUntil(() => uploadRowAt(`ws-${prefix}`, copy), 20_000);

    const owners = new Set<string>();
    const watch = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      for (let sample = 0; sample < 30; sample++) {
        for (const mapping of watch.allMappings(`ws-${prefix}`)) {
          owners.add(`${mapping.docId} -> ${mapping.relPath}`);
        }
        await wait(100);
      }
    } finally {
      watch.close();
    }

    expect([...owners]).toEqual([`${notes} -> ${kept}`]);
    expect(readdirSync(folder).sort()).toEqual([kept, copy].sort());
    expect(readFileSync(join(folder, kept), 'utf-8')).toBe(body);
    expect(readFileSync(join(folder, copy), 'utf-8')).toBe(body);
    expect(await serverText(notes)).toBe(body);
    expect(readdirSync(server.contentDir).filter((f) => f.startsWith(notes))).toEqual([
      `${notes}.md`,
    ]);
  }, 120_000);
});
