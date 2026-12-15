import { realpathSync } from 'node:fs';
import { Server } from 'node:http';
import { resolve } from 'node:path';
import {
  LOCAL_DIR,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { isDevChannel } from '@inkeep/openknowledge-core/constants/product';
import {
  openKnowledgeUserHomeDir,
  sandboxedTestStateRoot,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { attachNodeBrain, boundShutdown } from '@inkeep/openknowledge-node-sqlite-host';
import {
  createFolderAgentThreads,
  createHostLocalApi,
  folderBrainDocumentId,
  folderBrainOpens,
  folderComments,
  folderDocuments,
  type HostLocalApi,
  hostHomeDir,
  startLocalFolderBrain,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import {
  createBrainAcpRegistry,
  DESTROY_STEP_TIMEOUT_MS,
  getLogger,
  releaseServerLock,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import { createMachineSkillCatalog } from '@inkeep/openknowledge-server/machine-skill-catalog';
import type { Plugin, ViteDevServer } from 'vite';
import { type AssetRouting, routeAssets } from './asset-routing.ts';
import {
  applyDevServerChannel,
  devServerCliArgs,
  workspaceCliEntry,
} from './dev-server-channel.ts';

let configureServerInvocations = 0;

const PLUGIN_DIR = import.meta.dirname ?? new URL('.', import.meta.url).pathname;
const BRAIN_ROOT = resolve(PLUGIN_DIR, '../../../..');

const CONTENT_DIR = process.env.OK_TEST_CONTENT_DIR
  ? realpathSync(process.env.OK_TEST_CONTENT_DIR)
  : BRAIN_ROOT;

const isTestIsolated = Boolean(process.env.OK_TEST_CONTENT_DIR);
const SINGLE_DOC_REL_PATH = process.env.OK_TEST_SINGLE_DOC_REL_PATH || undefined;
const isEphemeralTest = isTestIsolated && SINGLE_DOC_REL_PATH !== undefined;
const TEST_BRAIN_DIR = process.env.OK_TEST_BRAIN_DIR
  ? realpathSync(process.env.OK_TEST_BRAIN_DIR)
  : undefined;
const ISOLATED_ROOT = isEphemeralTest ? (TEST_BRAIN_DIR ?? CONTENT_DIR) : CONTENT_DIR;
const ISOLATED_STATE_ROOT: { readonly stateRoot?: string } = isTestIsolated
  ? { stateRoot: resolve(ISOLATED_ROOT, OPENKNOWLEDGE_DIR, LOCAL_DIR, 'test-runtime') }
  : {};

let exitHandlerRegistered = false;
let latestLockDir: string | null = null;

type OkServerHost = Pick<ViteDevServer, 'httpServer' | 'middlewares'>;

type RuntimeTeardowns = Set<() => Promise<void>>;

function publishServerLock(server: OkServerHost, lockDir: string): void {
  server.httpServer?.once('listening', () => {
    const address = server.httpServer?.address();
    if (address && typeof address !== 'string')
      updateServerLockPort(lockDir, address.port, `http://localhost:${address.port}`);
  });
  latestLockDir = lockDir;
  if (!exitHandlerRegistered) {
    exitHandlerRegistered = true;
    process.once('exit', () => {
      if (latestLockDir === null) return;
      try {
        releaseServerLock(latestLockDir);
      } catch {}
    });
  }
}

async function attachStoreBackedHost(
  server: OkServerHost,
  brainDir: string,
  assetRouting: AssetRouting,
  localOpCliArgs: readonly string[] | undefined,
  activeRuntimeTeardowns: RuntimeTeardowns,
): Promise<() => Promise<void>> {
  const httpServer = server.httpServer;
  if (!(httpServer instanceof Server))
    throw new Error('The store-backed host requires a Vite HTTP/1 listener.');
  const log = getLogger('hocuspocus');
  const home = hostHomeDir({
    configHomeDir: isTestIsolated
      ? (sandboxedTestStateRoot(process.env, (message) => log.warn({}, message)) ?? ISOLATED_ROOT)
      : undefined,
  });
  const machineSkills = createMachineSkillCatalog(home);
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: CONTENT_DIR,
    brainDir,
    ...ISOLATED_STATE_ROOT,
    ...(isEphemeralTest ? { ephemeral: true, singleDocRelPath: SINGLE_DOC_REL_PATH } : {}),
    configHomeDir: home,
    servesUi: true,
    serverSkillMoves: true,
    enableTestRoutes: true,
  });
  const acpRegistry = createBrainAcpRegistry({
    lockDir: brain.lockDir,
    homeDir: home,
    log: getLogger('acp-registry'),
  });
  let acpThreadManager: ReturnType<typeof createFolderAgentThreads> | undefined;
  let localApi: HostLocalApi | undefined;
  let attachment: ReturnType<typeof attachNodeBrain> | undefined;
  try {
    if (!isEphemeralTest) {
      acpThreadManager = createFolderAgentThreads(
        brain,
        () => {
          const address = httpServer.address();
          const port = typeof address === 'object' && address !== null ? address.port : 5173;
          return { url: `http://localhost:${port}`, port };
        },
        {
          localOpCliArgs,
          registry: acpRegistry,
          globalDir: openKnowledgeUserHomeDir(home),
        },
      );
      await acpThreadManager.init();
    }
    localApi = createHostLocalApi({
      contentDir: CONTENT_DIR,
      projectDir: brainDir,
      projectId: brain.brainId,
      principal: brain.localPrincipal,
      ...folderBrainOpens(brain),
      acpRegistry,
      mutations: brain.mutations,
      singleFile: isEphemeralTest,
      runtime: brain.runtime,
      homeDirOverride: home,
      machineSkills,
      brainDocumentId: folderBrainDocumentId(brain),
      ...folderDocuments(brain),
      ...folderComments(brain),
    });
    attachment = attachNodeBrain(httpServer, brain, {
      acpThreadManager: acpThreadManager ?? null,
      localApi,
    });
  } catch (error) {
    for (const release of [
      () =>
        boundShutdown(
          acpThreadManager?.destroy() ?? Promise.resolve(),
          'Agent thread shutdown',
          DESTROY_STEP_TIMEOUT_MS,
        ),
      () =>
        boundShutdown(
          localApi?.close() ?? Promise.resolve(),
          'Local API mutation drain',
          DESTROY_STEP_TIMEOUT_MS,
        ),
      () => brain.close(),
    ]) {
      try {
        await release();
      } catch (cleanupError) {
        log.error({ err: cleanupError }, 'Store-backed dev host cleanup after a failed start');
      }
    }
    throw error;
  }
  const threads = acpThreadManager;
  publishServerLock(server, brain.lockDir);
  server.middlewares.use(attachment.middleware);
  server.middlewares.use(routeAssets(assetRouting, attachment.serveContent));
  let teardownPromise: Promise<void> | undefined;
  const teardown = (): Promise<void> => {
    teardownPromise ??= (async () => {
      const errors: unknown[] = [];
      for (const step of [
        () =>
          boundShutdown(
            threads?.destroy() ?? Promise.resolve(),
            'Agent thread shutdown',
            DESTROY_STEP_TIMEOUT_MS,
          ),
        () => attachment.close(),
        () => boundShutdown(localApi.close(), 'Local API mutation drain', DESTROY_STEP_TIMEOUT_MS),
        () => brain.close(),
      ]) {
        try {
          await step();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'Store-backed Vite teardown failed');
    })();
    void teardownPromise.finally(() => activeRuntimeTeardowns.delete(teardown)).catch(() => {});
    return teardownPromise;
  };
  activeRuntimeTeardowns.add(teardown);
  httpServer.on('close', () => {
    void teardown().catch((err) => log.error({ err }, 'HTTP close fallback teardown failed'));
  });
  log.info({ contentDir: CONTENT_DIR }, 'Store-backed host ready on /collab');
  return teardown;
}

export function hocuspocusPlugin(): Plugin {
  const activeRuntimeTeardowns: RuntimeTeardowns = new Set();
  return {
    name: 'hocuspocus',
    async buildEnd() {
      const results = await Promise.allSettled(
        [...activeRuntimeTeardowns].map((teardown) => teardown()),
      );
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (errors.length > 0) throw new AggregateError(errors, 'Hocuspocus Vite teardown failed');
    },
    async configureServer(server) {
      await attachOkServer(server, { kind: 'dev-server' }, activeRuntimeTeardowns);
    },
  };
}

export function prebuiltHocuspocusPlugin(): Plugin {
  const activeRuntimeTeardowns: RuntimeTeardowns = new Set();
  return {
    name: 'hocuspocus:prebuilt',
    apply: 'serve',
    async configurePreviewServer(server) {
      const teardown = await attachOkServer(
        server,
        { kind: 'prebuilt', bundleDir: resolve(server.config.root, server.config.build.outDir) },
        activeRuntimeTeardowns,
      );
      const closePreview = server.close.bind(server);
      server.close = async () => {
        const results = await Promise.allSettled([closePreview(), teardown()]);
        const errors = results
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) => result.reason);
        if (errors.length > 0) throw new AggregateError(errors, 'Prebuilt preview close failed');
      };
    },
  };
}

async function attachOkServer(
  server: OkServerHost,
  assetRouting: AssetRouting,
  activeRuntimeTeardowns: RuntimeTeardowns,
): Promise<() => Promise<void>> {
  await Promise.all([...activeRuntimeTeardowns].map((teardown) => teardown()));
  applyDevServerChannel(process.env);
  const localOpCliArgs = devServerCliArgs(BRAIN_ROOT, process.env);
  if (localOpCliArgs === undefined && isDevChannel(process.env)) {
    getLogger('hocuspocus').warn(
      { entry: workspaceCliEntry(BRAIN_ROOT) },
      'The workspace CLI is not built, so this dev server runs the openknowledge on PATH as Stable for MCP, git credentials and local operations, and refuses sign-in, sign-out, token storage and clone. Run pnpm build in the checkout, then restart pnpm dev.',
    );
  }
  configureServerInvocations += 1;
  if (configureServerInvocations > 1) {
    console.warn(
      `[collab] configureServer invoked ${configureServerInvocations}× — previous runtime drained; starting a fresh ServerInstance.`,
    );
  } else {
    console.info(`[collab] configureServer invocation=1 pid=${process.pid}`);
  }

  return attachStoreBackedHost(
    server,
    TEST_BRAIN_DIR ?? (isTestIsolated ? CONTENT_DIR : BRAIN_ROOT),
    assetRouting,
    localOpCliArgs,
    activeRuntimeTeardowns,
  );
}
