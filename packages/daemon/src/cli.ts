import { pathToFileURL } from 'node:url';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { createDesktopTransport } from './desktop-auth.ts';
import type { DaemonEvent } from './events.ts';
import { FolderLockedError } from './folder-lock.ts';
import { FolderSyncIdentitySlot } from './folder-sync/identity.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import { preflightCloudBrain } from './public-api.ts';
import { bindingStateDir, defaultBackupsRoot, defaultDaemonStateRoot } from './state-dir.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import { initDaemonTelemetry, shutdownDaemonTelemetry } from './telemetry.ts';
import {
  createAuthenticatedTransport,
  type DaemonTransport,
  type TransportIdentity,
} from './transport.ts';

export interface DaemonCliArgs {
  readonly folder: string;
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly stateDir: string;
  readonly auth?: 'desktop';
}

export class DaemonUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonUsageError';
  }
}

const USAGE =
  'Usage: ok-daemon --folder <path> --server <url> (--workspace <id> | --auth desktop) [--state-dir <path>]';

export function parseDaemonArgs(argv: readonly string[]): DaemonCliArgs {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined || !token.startsWith('--')) {
      throw new DaemonUsageError(`Unexpected argument '${token}'. ${USAGE}`);
    }
    if (!['--folder', '--server', '--workspace', '--state-dir', '--auth'].includes(token)) {
      throw new DaemonUsageError(`Unknown flag '${token}'. ${USAGE}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new DaemonUsageError(`Flag '${token}' needs a value. ${USAGE}`);
    }
    flags.set(token.slice(2), value);
    i++;
  }

  const folder = flags.get('folder');
  if (folder === undefined) throw new DaemonUsageError(`Missing required --folder. ${USAGE}`);
  let serverUrl = flags.get('server');
  if (serverUrl === undefined) throw new DaemonUsageError(`Missing required --server. ${USAGE}`);
  let workspaceId = flags.get('workspace');
  const auth = flags.get('auth');
  if (auth !== undefined && auth !== 'desktop')
    throw new DaemonUsageError(`Unsupported --auth. ${USAGE}`);
  if (auth === 'desktop') {
    if (workspaceId !== undefined)
      throw new DaemonUsageError(`--auth desktop reads the brain from --server. ${USAGE}`);
    const brain = parseCloudBrainUrl(serverUrl);
    if (!brain)
      throw new DaemonUsageError(
        '--auth desktop requires an HTTPS /brains/<brain-id> URL (HTTP is allowed on loopback).',
      );
    workspaceId = brain.projectId;
    serverUrl = brain.projectUrl;
  }
  if (workspaceId === undefined) {
    throw new DaemonUsageError(`Missing required --workspace. ${USAGE}`);
  }

  const stateDir =
    flags.get('state-dir') ??
    (auth === 'desktop' ? bindingStateDir(serverUrl, folder) : defaultDaemonStateRoot());
  return { folder, serverUrl, workspaceId, stateDir, ...(auth && { auth }) };
}

export interface CliResult {
  readonly code: number;
  readonly daemon?: SyncCoordinator;
}

function logRecoveryEvent(logger: DaemonLogger, event: DaemonEvent): void {
  switch (event.kind) {
    case 'doc-stuck':
      logger.info(
        {
          incidentId: event.incidentId,
          doc: event.docName,
          relPath: event.relPath,
          reason: event.reason,
          owner: event.owner,
          attempts: event.attempts,
          detail: event.detail,
        },
        'document stuck',
      );
      return;
    case 'doc-unstuck':
      logger.info(
        {
          incidentId: event.incidentId,
          doc: event.docName,
          relPath: event.relPath,
          how: event.how,
        },
        'document unstuck',
      );
      return;
    case 'repair':
      logger.info(
        { scope: event.scope, doc: event.docName, outcome: event.outcome },
        'repair finished',
      );
      return;
    default:
      return;
  }
}

export interface RunCliDeps {
  readonly logger?: DaemonLogger;
  readonly docFilter?: (serverDocName: string) => boolean;
  readonly desktopTransport?: (
    serverUrl: string,
    deps?: { readonly identity?: TransportIdentity },
  ) => Promise<DaemonTransport>;
  readonly legacyOperations?: boolean;
}

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<CliResult> {
  const logger = deps.logger ?? getDaemonLogger('daemon-cli');

  let args: DaemonCliArgs;
  try {
    args = parseDaemonArgs(argv);
  } catch (err) {
    if (err instanceof DaemonUsageError) {
      logger.error({}, err.message);
      return { code: 2 };
    }
    throw err;
  }

  try {
    const identity = new FolderSyncIdentitySlot();
    const protocol = deps.legacyOperations !== true;
    const transport =
      args.auth === 'desktop'
        ? await (deps.desktopTransport ?? createDesktopTransport)(args.serverUrl, { identity })
        : protocol
          ? createAuthenticatedTransport(
              args.serverUrl,
              async () => ({}),
              globalThis.fetch,
              undefined,
              undefined,
              identity,
            )
          : undefined;
    if (args.auth === 'desktop' && transport) await preflightCloudBrain(args.serverUrl, transport);
    const config: SyncCoordinatorConfig = {
      folder: args.folder,
      serverUrl: args.serverUrl,
      workspaceId: args.workspaceId,
      stateDir: args.stateDir,
      backupsRoot: defaultBackupsRoot(),
      onEvent: (event) => logRecoveryEvent(logger, event),
      ...(deps.logger !== undefined && { logger: deps.logger }),
      ...(deps.docFilter !== undefined && { docFilter: deps.docFilter }),
      ...(transport && { transport }),
      folderSync: protocol ? { identity } : 'legacy-local',
    };
    const daemon = await SyncCoordinator.start(config);
    logger.info(
      { folder: daemon.folder, workspace: daemon.workspaceId, server: daemon.serverUrl },
      'daemon bound to folder',
    );
    return { code: 0, daemon };
  } catch (err) {
    if (err instanceof FolderLockedError) {
      logger.error({ folder: err.folder, holderPid: err.holderPid }, err.message);
      return { code: 1 };
    }
    logger.error(
      {
        folder: args.folder,
        server: args.serverUrl,
        err: err instanceof Error ? err : new Error(String(err)),
      },
      'daemon startup failed',
    );
    return { code: 1 };
  }
}

async function main(): Promise<void> {
  initDaemonTelemetry();
  const { code, daemon } = await runCli(process.argv.slice(2));
  if (daemon === undefined) {
    await shutdownDaemonTelemetry();
    process.exit(code);
    return;
  }
  const shutdown = (): void => {
    void daemon
      .stop()
      .then(() => shutdownDaemonTelemetry())
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
