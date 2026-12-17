import type { ControlHandler, FolderSyncRefusal } from '@inkeep/openknowledge-core/server';
import {
  ControlError,
  CreateBrainFromFolderRequestSchema,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { readCliCloudPointer } from '../../commands/pointer.ts';
import type { HostBrainCredentials } from './brain-credentials.ts';
import { appAccountOwnsSync, type SyncFrontDoor } from './cli-sync-front-door.ts';
import { type FolderSyncCloud, folderSyncCloud } from './folder-sync-cloud.ts';
import {
  createFolderSyncService,
  type FolderSyncCallEvent,
  type FolderSyncService,
} from './folder-sync-service.ts';
import { pendingFolderBrains } from './pending-folder-brains.ts';
import type { HostSync } from './sync.ts';

export interface HostFolderSyncOptions {
  readonly home: string;
  readonly dataDir: string;
  readonly kind: 'app' | 'cli';
  readonly cliCommand: string;
  readonly productName: string;
  readonly signInAdvice: { readonly command: string; readonly selection: string };
  readonly sync: Pick<HostSync, 'manager' | 'bindings' | 'syncing'>;
  readonly credentials: Pick<HostBrainCredentials, 'ensure'>;
  readonly frontDoor: SyncFrontDoor;
  readonly log: (message: string) => void;
  readonly logger?: {
    info(fields: FolderSyncCallEvent, message: string): void;
    error(fields: FolderSyncCallEvent, message: string): void;
  };
}

function accountOrigin(home: string, kind: 'app' | 'cli'): string | null {
  const pointer = kind === 'app' ? readFederatedMcpPointer(home) : readCliCloudPointer(home);
  return pointer === undefined ? null : new URL(pointer.resource).origin;
}

export function hostFolderSync(options: HostFolderSyncOptions): FolderSyncService {
  const { home, kind, sync, logger } = options;
  const signInCode = kind === 'app' ? 'cloud-sign-in-required' : 'cloud-cli-sign-in-required';
  const signIn: FolderSyncRefusal = {
    kind: 'refused',
    code: signInCode,
    message:
      kind === 'app'
        ? 'Sign in to OpenKnowledge Cloud in the app, then try again.'
        : [
            `Sign in with \`${options.signInAdvice.command} login\`, then try again.`,
            options.signInAdvice.selection,
          ]
            .filter(Boolean)
            .join(' '),
    retryable: false,
  };
  const cloud = async (): Promise<FolderSyncCloud | FolderSyncRefusal> => {
    let origin: string | null;
    try {
      origin = accountOrigin(home, kind);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      options.log(
        `folder sync could not read the sign-in on this computer${code === undefined ? '' : ` (${code})`}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return signIn;
    }
    if (origin === null) {
      options.log('folder sync found no signed-in account for this process');
      return signIn;
    }
    const token = await options.frontDoor
      .apiToken(origin, { interactive: false })
      .catch((error: unknown) => {
        options.log(
          `folder sync could not read the account: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { kind: 'unavailable' } as const;
      });
    if (token.kind !== 'token') options.log(`folder sync account answered ${token.kind}`);
    if (token.kind === 'signed-out' || token.kind === 'sign-in-required') return signIn;
    if (token.kind !== 'token')
      return {
        kind: 'refused',
        code: 'cloud-unavailable',
        message: 'The account could not be read right now. Try again shortly.',
        retryable: true,
      };
    return folderSyncCloud({ origin, token: token.token.accessToken, signInCode });
  };
  return createFolderSyncService({
    home,
    cliCommand: options.cliCommand,
    productName: options.productName,
    hostKind: kind,
    appSignedIn: () => appAccountOwnsSync(home),
    manager: sync.manager,
    bindings: () => sync.bindings(),
    syncing: (work) => sync.syncing(work),
    ensureCredential: (brainUrl) => options.credentials.ensure(brainUrl, 'manual'),
    cloud,
    pending: pendingFolderBrains(options.dataDir),
    lockHolder: async (brainUrl, folder) => {
      const daemon = await import('@inkeep/openknowledge-daemon');
      const holder = daemon.readFolderLockHolder(folder, daemon.bindingStateDir(brainUrl, folder));
      if (holder === null) return null;
      const { assessLockHolder } = await import('@inkeep/openknowledge-server');
      const { verdict } = assessLockHolder(
        { pid: holder.pid, startedAt: holder.startedAt },
        { sameMachine: true, formatRecordsMachineId: false, refuseHolderStartedAfterLock: true },
      );
      return verdict === 'writer' ? { pid: holder.pid, lockPath: holder.lockPath } : null;
    },
    ...(logger === undefined
      ? {}
      : {
          event: (fields: FolderSyncCallEvent, message: string) =>
            fields.result === 'threw'
              ? logger.error(fields, message)
              : logger.info(fields, message),
        }),
  });
}

export function createBrainFromFolderHandler(folderSync: FolderSyncService): ControlHandler {
  return (params, connection) => {
    if (connection.client !== 'app')
      throw new ControlError('unsupported', 'Only the app creates a brain from a folder this way.');
    const request = CreateBrainFromFolderRequestSchema.safeParse(params);
    if (!request.success)
      throw new ControlError(
        'bad-request',
        'create-brain-from-folder takes folder, name, workspaceId, uploadConsent and waitMs.',
      );
    return folderSync(
      { kind: 'create_from_folder', ...request.data },
      new AbortController().signal,
    );
  };
}
