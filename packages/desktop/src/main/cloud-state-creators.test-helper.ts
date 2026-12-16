import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { Doc } from 'yjs';
import type { Base16Palette } from '../../../core/src/theme/base16.ts';

declare global {
  var __OK_DESKTOP_VARIANT__: import('../shared/desktop-variant.ts').DesktopVariantName | undefined;
}

const subtree = new URL('../../../../', import.meta.url);
const log = { info() {}, warn() {}, error() {}, debug() {} };
const timestamp = '2026-11-11T00:00:00.000Z';
const workspaceId = '00000000-0000-4000-8000-000000000001';
const brainUrl = `https://cloud.example/projects/${workspaceId}`;

function brainFolder(home: string) {
  const folder = join(home, 'project');
  mkdirSync(folder, { mode: 0o700 });
  return folder;
}

export async function runCloudStateCreator(name: string, home: string) {
  process.env.LOG_LEVEL = 'silent';
  process.env.OPENKNOWLEDGE_LOG_LEVEL = 'silent';
  const root = join(home, '.openknowledge-cloud');
  assert.equal(existsSync(root), false);
  switch (name) {
    case 'federated pointer': {
      const producer = await import('../../../core/src/federated-mcp-pointer.ts');
      const pointer = {
        resource: brainUrl,
        issuer: 'https://cloud.example',
        keyringService: 'test-cloud',
      };
      producer.writeFederatedMcpPointer(home, pointer);
      assert.deepEqual(producer.readFederatedMcpPointer(home), pointer);
      break;
    }
    case 'project state folder record': {
      const producer = await import('../../../core/src/named-brain-lock-dir.ts');
      producer.recordBrainStateFolder(brainFolder(home));
      break;
    }
    case 'saved theme store lock and save': {
      const producer = await import('../../../server/src/saved-themes-write.ts');
      const { BASE16_SLOTS } = await import('../../../core/src/index.ts');
      const palette = Object.fromEntries(
        BASE16_SLOTS.map((slot, index) => [
          slot,
          `#${(index * 16).toString(16).padStart(2, '0').repeat(3)}`,
        ]),
      ) as Base16Palette;
      await producer.saveSavedTheme({
        name: 'cloud-theme',
        scheme: { name: 'Cloud theme', variant: 'dark', palette },
        homedirOverride: home,
      });
      break;
    }
    case 'skill state lock and file': {
      const producer = await import('../../../server/src/skill-state.ts');
      await producer.writeBundleDecision(home, 'open-knowledge', true, log);
      assert.equal(existsSync(producer.skillStateYamlPath(home)), true);
      break;
    }
    case 'skill installation event': {
      const producer = await import('../../../server/src/skill-install-events.ts');
      await producer.recordSkillInstallEvent(
        { ts: timestamp, surface: 'desktop-direct', target: 'cli-hosts', outcome: 'skip-current' },
        { homedir: () => home, warn() {} },
      );
      assert.equal(existsSync(join(root, producer.SKILL_INSTALL_EVENTS_FILENAME)), true);
      break;
    }
    case 'displaced edit backup': {
      const producer = await import('../../../server/src/edit-backups.ts');
      const result = await producer.backUpDisplacedVersion(
        home,
        null,
        'skills/cloud.md',
        'saved text',
        'cloud.md',
      );
      assert.ok(result);
      break;
    }
    case 'Cloud PATH shims and marker': {
      globalThis.__OK_DESKTOP_VARIANT__ = 'cloud';
      const producer = await import('./path-install.ts');
      const bundle = join(home, 'Applications', 'OpenKnowledge Cloud.app', 'Contents', 'MacOS');
      mkdirSync(bundle, { recursive: true });
      const executablePath = join(bundle, 'OpenKnowledge Cloud');
      writeFileSync(executablePath, 'owned executable fixture');
      await producer.ensureCliOnPath({
        executablePath,
        isPackaged: true,
        platform: 'darwin',
        forceEnv: null,
        reclaimDisableEnv: null,
        home,
        bundleVersion: '0.0.0',
        consentDecision: { status: 'granted', at: timestamp },
        env: {},
        logger: { event() {} },
        spawn: async () => ({ code: 1, stdout: '', stderr: 'shell unavailable' }),
      });
      assert.equal(existsSync(producer.pathInstallMarkerPath(home, 'darwin', {})), true);
      break;
    }
    case 'Cloud external project initialization': {
      const producer = await import('../../../server/src/init-brain.ts');
      producer.initContent(brainFolder(home));
      break;
    }
    case 'named SQLite project creation': {
      const producer = await import('../../../node-sqlite-host/src/named-brain.ts');
      const result = await producer.createNamedBrain('cloud-project');
      assert.equal(existsSync(result.databasePath), true);
      break;
    }
    case 'ACP registry cache': {
      const producer = await import('../../../server/src/acp/registry.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const registry = producer.createBrainAcpRegistry({
        lockDir: join(home, 'project-locks'),
        homeDir: home,
        log,
        fetchImpl: async () => Response.json({ agents: [] }),
      });
      const catalog = await registry.getCatalog();
      assert.deepEqual(catalog.agents, []);
      break;
    }
    case 'managed runtime staging': {
      const producer = await import('../../../server/src/acp/managed-runtime.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      await assert.rejects(
        producer.ensureManagedRuntime('node', log, {
          fetchImpl: async () => new Response('missing artifact', { status: 404 }),
        }),
      );
      break;
    }
    case 'agent binary staging': {
      const producer = await import('../../../server/src/acp/launch.ts');
      const { registryPlatformKey } = await import('../../../server/src/acp/registry.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const platform = registryPlatformKey() as string;
      const previousFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response('missing artifact', { status: 404 });
      try {
        await assert.rejects(
          producer.resolveRegistryLaunch(
            {
              id: 'cloud-agent',
              name: 'Cloud agent',
              version: '1.0.0',
              distribution: {
                binary: {
                  [platform]: { archive: 'https://artifact.invalid/agent.tar.gz', cmd: 'agent' },
                },
              },
            },
            platform,
            log,
            undefined,
            async (launch) => launch,
            { confirmUnverifiedBinary: async () => true },
          ),
        );
      } finally {
        globalThis.fetch = previousFetch;
      }
      break;
    }
    case 'ACP thread persistence': {
      const producer = await import('../../../server/src/acp/thread-persistence.ts');
      const { openKnowledgeUserHomeDir } = await import(
        '../../../core/src/constants/openknowledge-user-home.ts'
      );
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const [primaryDir] = producer.acpThreadStoreRoots(openKnowledgeUserHomeDir(home), null);
      const store = new producer.ThreadPersistenceStore({ primaryDir, legacyCwds: [], log });
      await store.init();
      break;
    }
    case 'skill placement ledger': {
      const producer = await import('../../../server/src/skill-placements-store.ts');
      const folder = brainFolder(home);
      await producer.mutateSkillPlacementsStore(folder, (store) => {
        store.roots = ['skills'];
      });
      assert.deepEqual(producer.readSkillPlacementsStore(folder).roots, ['skills']);
      break;
    }
    case 'retained skill move ledger': {
      const producer = await import('../../../server/src/skill-move-retained-store.ts');
      const folder = brainFolder(home);
      await producer.recordSkillMoveRetention(folder, 'project', 'cloud', {
        retainedAt: timestamp,
        from: 'skills/previous',
        to: 'skills/cloud',
        sourceState: 'intact',
        reason: 'destination retained',
        retainedContentHash: 'a'.repeat(64),
      });
      assert.ok(producer.readSkillMoveRetention(folder, 'project', 'cloud'));
      break;
    }
    case 'gateway run-directory lock': {
      mkdirSync(root, { mode: 0o700 });
      const { DESKTOP_PRODUCTS } = await import('../../../core/src/constants/product.ts');
      const { backgroundHostPaths } = await import('../../../core/src/background-host/paths.ts');
      const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
      const producer = await import('../../../server/src/process-lock.ts');
      const lock = producer.acquireProcessLock({
        lockName: 'gateway',
        lockDir: paths.runDir,
        metadata: { port: 0, worktreeRoot: paths.stateRoot, host: 'cli' },
      });
      lock.release();
      break;
    }

    case 'MCP status marker': {
      const hook = registerHooks({
        resolve(specifier, context, next) {
          return specifier === '@inkeep/openknowledge'
            ? { url: new URL('packages/cli/src/index.ts', subtree).href, shortCircuit: true }
            : next(specifier, context);
        },
      });
      try {
        const producer = await import('./mcp-wiring.ts');
        producer.writeMcpStatusMarker(home, { configured: false, skippedAt: timestamp });
        assert.equal(
          (
            producer.readMcpStatusMarker(home) as NonNullable<
              ReturnType<typeof producer.readMcpStatusMarker>
            >
          ).configured,
          false,
        );
      } finally {
        hook.deregister();
      }
      break;
    }
    case 'daemon binding folder lock': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const { FolderLock } = await import('../../../daemon/src/folder-lock.ts');
      const folder = brainFolder(home);
      const lock = FolderLock.acquire({ folder, stateDir: bindingStateDir(brainUrl, folder) });
      lock.release();
      break;
    }
    case 'external skill first-write backup': {
      const producer = await import('../../../server/src/managed-artifact-persistence.ts');
      const registry = await import('../../../server/src/external-skill-registry.ts');
      const folder = brainFolder(home);
      const skillDir = join(home, 'external-skill');
      mkdirSync(skillDir, { mode: 0o700 });
      const prefix = '---\nname: cloud\ndescription: test\n---\n';
      writeFileSync(join(skillDir, 'SKILL.md'), `${prefix}Old body.\n`);
      registry.registerExternalSkill('cloud', skillDir);
      const document = new Doc();
      const reconciled = new Map<string, string>();
      try {
        document.getText('source').insert(0, `${prefix}New body.\n`);
        await producer.storeManagedArtifactDoc(document, '__extskill__/cloud', 'agent', {
          projectDir: folder,
          homedirOverride: home,
          lkgCache: new Map(),
          setReconciledBase: (n, v) => reconciled.set(n, v),
          getReconciledBase: (n) => reconciled.get(n),
          notices: null,
        });
        assert.equal(existsSync(join(root, 'edit-backups', 'cloud', 'SKILL.md.bak')), true);
      } finally {
        document.destroy();
        registry.unregisterExternalSkill('cloud');
      }
      break;
    }
    case 'Slidev plugin installer/failure record': {
      const producer = await import('./cloud/slidev-plugin.ts');
      const toolchain = await import('./cloud/slidev-toolchain.ts');
      const { openKnowledgeUserHomeDir } = await import(
        '../../../core/src/constants/openknowledge-user-home.ts'
      );
      const files = toolchain.slidevPluginFiles({
        isPackaged: false,
        resourcesPath: home,
        mainDir: new URL('../../out/main/', import.meta.url).pathname,
      });
      const plugin = producer.createSlidevPlugin({
        manifest: files.manifest,
        root: join(openKnowledgeUserHomeDir(home), 'plugins', 'slidev'),
        verifier: { executable: process.execPath, script: files.verifyScript },
        runtimeSupported: () => true,
        ensureRuntime: async () => ({ binDir: dirname(process.execPath) }),
        runtimeDownloadMB: async () => 0,
        env: {},
        run: async () => ({ exitCode: 1, signal: null, stderr: 'npm error code ENOTFOUND' }),
      });
      try {
        await plugin.requestInstall();
        while ((await plugin.status()).state === 'installing')
          await new Promise((resolve) => setImmediate(resolve));
        assert.ok(
          readdirSync(join(root, 'plugins', 'slidev')).some((path) => path.endsWith('.failed')),
        );
      } finally {
        plugin.stop();
        (await import('./desktop-logger.ts')).flushDesktopLogger();
      }
      break;
    }
    case 'principal cache': {
      const producer = await import('../../../server/src/principal.ts');
      await producer.loadPrincipal(brainFolder(home));
      break;
    }
    case 'removed-document journal': {
      const producer = await import('../../../server/src/removed-docs-journal.ts');
      const { storedDocumentPath } = await import('../../../core/src/document-path.ts');
      const folder = brainFolder(home);
      producer.saveRemovedDocsJournal(folder, [
        [storedDocumentPath('cloud.md'), { kind: 'deleted', addedAt: 1 }],
      ]);
      assert.equal(producer.loadRemovedDocsJournal(folder).length, 1);
      break;
    }
    case 'plugin skill baselines': {
      const producer = await import('../../../server/src/plugin-skill-baseline.ts');
      const store = producer.openPluginBaselines(brainFolder(home));
      store.isModified('project', 'cloud', 'local-hash', 'upstream-hash');
      store.flush();
      break;
    }
    case 'upload staging': {
      const producer = await import('../../../server/src/upload-staging.ts');
      producer.mintTempUploadPath(join(root, 'brains', workspaceId, 'local', 'tmp'));
      break;
    }
    case 'import progress journal': {
      const { startLocalFolderBrain: startLocalFolderProject } = await import(
        '../../../node-sqlite-host/src/local-folder.ts'
      );
      const { DEFAULT_DIAGNOSTICS_RECORD } = await import('../../../core/src/settings/list.ts');
      const brain = await startLocalFolderProject({
        contentDir: brainFolder(home),
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      });
      try {
        await brain.opening;
        assert.equal(
          statSync(join(brain.localBrain.project.stateDirectory, 'local')).mode & 0o777,
          0o700,
        );
      } finally {
        await brain.close();
      }
      break;
    }
    case 'project skills lock': {
      const producer = await import('../../../server/src/skills-lock-store.ts');
      const { SKILLS_LOCK_REL } = await import('../../../core/src/skills-catalog/index.ts');
      const { brainStateRoot } = await import('../../../core/src/named-brain-lock-dir.ts');
      await producer.mutateSkillsLock(
        join(brainStateRoot(brainFolder(home)), ...SKILLS_LOCK_REL),
        (state) => state,
      );
      break;
    }
    case 'named project metadata JSON': {
      const metadata = await import('../../../node-sqlite-host/src/named-brain-metadata.ts');
      const producer = await import('../../../node-sqlite-host/src/json-file.ts');
      const directory = metadata.brainDirectory('cloud-json', {});
      await producer.writeJsonAtomically(join(directory, metadata.BRAIN_METADATA_FILE), {
        version: 1,
        name: 'cloud-json',
        projectId: workspaceId,
      });
      break;
    }
    case 'replaced skill asset backup': {
      const producer = await import('../../../node-sqlite-host/src/skill-assets.ts');
      const folder = brainFolder(home);
      const path = '.agents/skills/cloud/asset.bin';
      const old = Buffer.from('old bytes');
      const bytes = Buffer.from('new bytes');
      mkdirSync(dirname(join(folder, path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, path), old);
      const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
      let stored = sha(old);
      let settles = 0;
      const writer = producer.createFolderSkillAssetWriter({
        contentDir: folder,
        brainDir: folder,
        uploadStagingDir: join(root, 'brains', workspaceId, 'local', 'tmp'),
        assertContentPath() {},
        settleProjection: async () => {
          if (++settles > 1) stored = sha(bytes);
          return true;
        },
        isSkillFolderFile: (candidate) => candidate === path,
        storedSha256: () => stored,
        hold: async () => () => {},
      });
      await writer({
        path,
        bytes,
        principalId: 'test-principal',
        attribution: { actor: 'test-principal', session: 'test-session', onBehalfOf: null },
        authorized: () => true,
      });
      assert.deepEqual(readFileSync(join(folder, path)), bytes);
      break;
    }
    case 'daemon runner': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const producer = await import('../../../daemon/src/run-daemon.ts');
      const folder = brainFolder(home);
      const running = await producer.runDaemon({
        folder,
        stateDir: bindingStateDir(brainUrl, folder),
        serverUrl: brainUrl,
        workspaceId,
        router: {
          route() {
            throw new Error('No watcher is active');
          },
        },
        onBatch() {},
        onAssetTouch() {},
        ignored: () => false,
        watch: false,
      });
      await running.stop();
      break;
    }
    case 'imported binding seed': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const producer = await import('../../../daemon/src/seed-imported-binding.ts');
      const folder = brainFolder(home);
      await producer.seedImportedBinding({
        attemptId: 'cloud-import',
        workspaceId,
        folder,
        stateDir: bindingStateDir(brainUrl, folder),
        documents: [],
        assets: [],
      });
      break;
    }
    case 'sync coordinator start': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const { createDaemonLogger } = await import('../../../daemon/src/logger.ts');
      const { SyncCoordinator } = await import('../../../daemon/src/sync-coordinator.ts');
      const { FolderSyncIdentitySlot } = await import(
        '../../../daemon/src/folder-sync/identity.ts'
      );
      const folder = brainFolder(home);
      const serverUrl = 'http://127.0.0.1:1';
      const running = await SyncCoordinator.start({
        folderSync: { identity: new FolderSyncIdentitySlot() },
        folder,
        stateDir: bindingStateDir(serverUrl, folder),
        workspaceId,
        serverUrl,
        mode: 'upload-only',
        watchFolder: false,
        changeDriven: false,
        logger: createDaemonLogger('cloud-creator', { level: 'silent' }),
        transport: {
          fetch: async (url) =>
            new URL(url).pathname.endsWith('/files')
              ? Response.json({ items: [], nextCursor: null, folderRevision: null })
              : new Response(null, { status: 404 }),
        },
      });
      await running.stop();
      break;
    }
    case 'retired binding replacement': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const { CustodyStore } = await import('../../../daemon/src/custody-store.ts');
      const producer = await import('../../../daemon/src/folder-sync/replacement.ts');
      const folder = brainFolder(home);
      const retiredHome = join(home, 'retired-profile');
      mkdirSync(retiredHome, { mode: 0o700 });
      process.env.HOME = retiredHome;
      let fromDir: string;
      try {
        fromDir = bindingStateDir(brainUrl, folder);
      } finally {
        process.env.HOME = home;
      }
      mkdirSync(fromDir, { recursive: true, mode: 0o700 });
      const store = CustodyStore.open(join(fromDir, 'custody.db'));
      try {
        const journal = store.folderSyncJournalFor(workspaceId);
        journal.ensureClientBindingId();
        journal.writeIdentity({
          bindingId: '00000000-0000-4000-8000-000000000002',
          incarnationId: '00000000-0000-4000-8000-000000000003',
        });
      } finally {
        store.close();
      }
      const result = producer.prepareFolderSyncReplacement(
        { stateDir: fromDir, workspaceId },
        { stateDir: bindingStateDir(brainUrl, folder), workspaceId },
      );
      assert.equal(result, 'prepared');
      break;
    }
    default:
      await runAdditionalCreator(name, home, root);
  }
}

async function runAdditionalCreator(name: string, home: string, root: string) {
  const producer = await import('./cloud-state-additional.test-helper.ts');
  await producer.runAdditionalCreator(name, home, root);
}
