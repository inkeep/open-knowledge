import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cloudStateDirectoryMode,
  currentHomePath,
} from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type { FolderSyncBatch } from '@inkeep/openknowledge-core/public-api';
import { CustodyStore } from '../custody-store.ts';
import type { DaemonLogger } from '../logger.ts';
import type { FolderSyncApi } from './api.ts';
import { FolderSyncExecutor } from './executor.ts';
import type { PendingReplacement, StoredFolderSyncBinding } from './journal.ts';

export interface FolderSyncCustodyRef {
  readonly stateDir: string;
  readonly workspaceId: string;
}

export type ReplacementPreparation = 'prepared' | 'not-registered' | 'no-custody';

function custodyPath(stateDir: string): string {
  return join(currentHomePath(stateDir), 'custody.db');
}

function registrationFollowedBy(
  from: FolderSyncCustodyRef,
  stored: StoredFolderSyncBinding | null,
): PendingReplacement | null {
  if (stored === null) return null;
  if (stored.replaces !== null) return stored.replaces;
  return stored.identity === null
    ? null
    : { ...stored.identity, stateDir: from.stateDir, workspaceId: from.workspaceId };
}

export function prepareFolderSyncReplacement(
  from: FolderSyncCustodyRef,
  to: FolderSyncCustodyRef,
): ReplacementPreparation {
  if (!existsSync(custodyPath(from.stateDir))) return 'no-custody';
  const old = CustodyStore.open(custodyPath(from.stateDir));
  let followed: PendingReplacement | null;
  try {
    followed = registrationFollowedBy(
      from,
      old.folderSyncJournalFor(from.workspaceId).readBinding(),
    );
  } finally {
    old.close();
  }
  if (followed === null) return 'not-registered';
  mkdirSync(to.stateDir, { recursive: true, mode: cloudStateDirectoryMode(to.stateDir) });
  const next = CustodyStore.open(custodyPath(to.stateDir));
  try {
    next.folderSyncJournalFor(to.workspaceId).writeReplacement(followed);
  } finally {
    next.close();
  }
  return 'prepared';
}

const UNUSED_API = new Proxy({} as FolderSyncApi, {
  get() {
    throw new Error('recording a replaced batch makes no cloud request');
  },
});

export async function recordReplacedBatch(
  replaces: FolderSyncCustodyRef,
  sealed: FolderSyncBatch,
  logger: DaemonLogger,
): Promise<void> {
  if (sealed.kind === 'unknown') {
    logger.warn(
      { workspaceId: replaces.workspaceId },
      'the replacement returned an unfamiliar batch kind and the previous folder sync journal stays pending',
    );
    return;
  }
  if (!existsSync(custodyPath(replaces.stateDir))) return;
  const custody = CustodyStore.open(custodyPath(replaces.stateDir));
  try {
    const journal = custody.folderSyncJournalFor(replaces.workspaceId);
    const local = journal.unacknowledged().find((entry) => entry.batchId === sealed.id);
    if (local === undefined) return;
    const adopted = await new FolderSyncExecutor({
      api: UNUSED_API,
      journal,
      logger,
    }).adoptServerBatch(local.batchKey, sealed);
    if (!adopted)
      logger.warn(
        { batchKey: local.batchKey },
        'the replacement did not provide a usable final batch and the previous folder sync journal stays pending',
      );
  } finally {
    custody.close();
  }
}
