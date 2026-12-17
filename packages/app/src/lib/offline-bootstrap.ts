import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import {
  PrincipalSuccessSchema,
  principalCreatedAtOf,
} from '@inkeep/openknowledge-core/schemas/api';
import { localItem, type StoredItem } from './browser-storage/web-storage';
import type { CloudBrainRef } from './data/clients/clients';
import { pageBrain } from './storage-scope';

const OFFLINE_BOOTSTRAP_VERSION = 2;

export interface OfflineBootstrapSnapshot {
  readonly config: Record<string, unknown>;
  readonly principal: Principal | null;
  readonly savedAt: number;
}

function offlineBootstrapItemFor(brain: CloudBrainRef): StoredItem | undefined {
  return localItem(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.offlineBootstrap, { per: 'brain', brain });
}

function offlineBootstrapItem(): StoredItem | undefined {
  const shown = pageBrain();
  return shown?.kind === 'cloud' ? offlineBootstrapItemFor(shown.brain) : undefined;
}

export function saveOfflineBootstrap(
  config: Record<string, unknown>,
  principal: Principal | null,
): void {
  const saved = offlineBootstrapItem()?.write(
    JSON.stringify({ v: OFFLINE_BOOTSTRAP_VERSION, config, principal, savedAt: Date.now() }),
  );
  if (saved === false) console.warn('[offline] could not save offline bootstrap');
}

function withCreatedAt(principal: unknown): unknown {
  if (
    typeof principal !== 'object' ||
    principal === null ||
    'createdAt' in principal ||
    !('created_at' in principal)
  )
    return principal;
  const { created_at: recorded, ...rest } = principal;
  return typeof recorded === 'string'
    ? { ...rest, createdAt: principalCreatedAtOf(recorded) }
    : principal;
}

function withCreateDocuments(principal: unknown): unknown {
  if (typeof principal !== 'object' || principal === null || !('capabilities' in principal))
    return principal;
  const { capabilities } = principal;
  if (
    typeof capabilities !== 'object' ||
    capabilities === null ||
    !('createDocument' in capabilities)
  )
    return principal;
  return {
    ...principal,
    capabilities: Object.fromEntries(
      Object.entries(capabilities).map(([action, decision]) => [
        action === 'createDocument' ? 'createDocuments' : action,
        decision,
      ]),
    ),
  };
}

export function readOfflineBootstrap(): OfflineBootstrapSnapshot | null {
  return readSnapshot(offlineBootstrapItem());
}

export function readOfflineBootstrapFor(brain: CloudBrainRef): OfflineBootstrapSnapshot | null {
  return readSnapshot(offlineBootstrapItemFor(brain));
}

function readSnapshot(item: StoredItem | undefined): OfflineBootstrapSnapshot | null {
  const raw = item?.read() ?? null;
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as {
      v?: unknown;
      config?: unknown;
      principal?: unknown;
      savedAt?: unknown;
    };
    if (record.v !== OFFLINE_BOOTSTRAP_VERSION) return null;
    if (
      typeof record.config !== 'object' ||
      record.config === null ||
      Array.isArray(record.config)
    ) {
      return null;
    }
    let principal: Principal | null = null;
    if (record.principal !== null && record.principal !== undefined) {
      const result = PrincipalSuccessSchema.safeParse(
        withCreateDocuments(withCreatedAt(record.principal)),
      );
      if (!result.success) return null;
      principal = result.data;
    }
    return {
      config: record.config as Record<string, unknown>,
      principal,
      savedAt: typeof record.savedAt === 'number' ? record.savedAt : 0,
    };
  } catch {
    return null;
  }
}
