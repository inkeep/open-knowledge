import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { currentHomePath } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type {
  RetiredBindingRecovery,
  RetiredCloudFolderBinding,
  RetiredRecoveryOutcome,
} from '../bindings/binding-retirement.ts';
import { CustodyStore } from '../custody-store.ts';
import { createDaemonLogger, type DaemonLogger } from '../logger.ts';
import {
  createAuthenticatedTransport,
  DaemonAuthenticationError,
  type DaemonTransport,
} from '../transport.ts';
import { createFolderSyncApi, type FolderSyncApi } from './api.ts';
import { FolderSyncExecutor } from './executor.ts';
import { FolderSyncIdentitySlot } from './identity.ts';

export interface RetiredRecoveryOptions {
  readonly logger?: DaemonLogger;
  readonly api?: (record: RetiredCloudFolderBinding, transport: DaemonTransport) => FolderSyncApi;
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export function createRetiredBindingRecovery(
  options: RetiredRecoveryOptions = {},
): RetiredBindingRecovery {
  const log = options.logger ?? createDaemonLogger('folder-sync-retired');
  return {
    async recover(
      record: RetiredCloudFolderBinding,
      headers: Readonly<Record<string, string>>,
    ): Promise<RetiredRecoveryOutcome> {
      const path = join(currentHomePath(record.stateDir), 'custody.db');
      if (!existsSync(path)) return { kind: 'settled' };
      const custody = CustodyStore.open(path, { logger: log });
      try {
        const journal = custody.folderSyncJournalFor(record.workspaceId);
        const pending = journal.unacknowledged();
        if (pending.length === 0) return { kind: 'settled' };
        const identity = new FolderSyncIdentitySlot();
        identity.set(journal.readBinding()?.identity ?? null);
        const transport = createAuthenticatedTransport(
          record.projectUrl,
          async () => headers,
          options.fetch,
          undefined,
          undefined,
          identity,
        );
        const api =
          options.api?.(record, transport) ?? createFolderSyncApi(record.projectUrl, transport);
        const executor = new FolderSyncExecutor({ api, journal, logger: log });
        let unresolved = false;
        for (const batch of pending) {
          try {
            if (
              (batch.state === 'open' && (await executor.recheck(batch.batchKey)) === 'unknown') ||
              (await executor.recover(batch.batchKey)) === 'unresolved'
            )
              unresolved = true;
          } catch (error) {
            if (error instanceof DaemonAuthenticationError) throw error;
            log.warn(
              {
                projectUrl: record.projectUrl,
                batchKey: batch.batchKey,
                err: error instanceof Error ? error : new Error(String(error)),
              },
              'recovering a turned-off folder sync batch failed',
            );
            unresolved = true;
          }
        }
        log.info(
          { unresolved, batches: pending.length },
          'checked the outcomes a turned-off folder left in the cloud',
        );
        return unresolved ? { kind: 'pending' } : { kind: 'settled' };
      } finally {
        custody.close();
      }
    },
  };
}
