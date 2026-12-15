import type {
  CloudAssetLinkLeaseAction,
  CloudAssetLinkLeaseResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { LinkLease } from '@inkeep/openknowledge-daemon';
import { isRecordWithKeys } from './strict-record.ts';

interface LeaseWebContents {
  readonly id: number;
  once(event: 'destroyed', listener: () => void): unknown;
  on(event: 'did-navigate', listener: () => void): unknown;
  on(event: 'render-process-gone', listener: () => void): unknown;
}

interface AssetLinkLeaseForward {
  lease(brainUrl: string, lease: LinkLease): void;
  release(brainUrl: string, lease: LinkLease): void;
}

export interface AssetLinkLeases {
  decide(
    sender: LeaseWebContents,
    shownBrainUrl: string | null,
    raw: unknown,
  ): CloudAssetLinkLeaseResult;
}

interface HeldLease {
  readonly projectUrl: string;
  readonly lease: LinkLease;
  readonly holders: Set<number>;
}

interface LeaseRequest {
  readonly projectUrl: string;
  readonly action: CloudAssetLinkLeaseAction;
  readonly lease: LinkLease;
}

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'projectUrl',
  'action',
  'relPath',
  'parentDocName',
]);

const MAX_FIELD_LENGTH = 4096;

function isLeaseField(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_FIELD_LENGTH &&
    !value.includes('\0')
  );
}

function parseLeaseRequest(raw: unknown): LeaseRequest | null {
  if (!isRecordWithKeys(raw, REQUEST_KEYS)) return null;
  const { kind, projectUrl: brainUrl, action, relPath, parentDocName } = raw;
  if (kind !== 'asset-link-lease' || (action !== 'take' && action !== 'release')) return null;
  if (!isLeaseField(brainUrl) || !isLeaseField(relPath) || !isLeaseField(parentDocName)) {
    return null;
  }
  return { projectUrl: brainUrl, action, lease: { relPath, docName: parentDocName } };
}

function heldKey(brainUrl: string, lease: LinkLease): string {
  return `${brainUrl}\u0000${lease.relPath}\u0000${lease.docName}`;
}

export function createAssetLinkLeases(forward: AssetLinkLeaseForward): AssetLinkLeases {
  const held = new Map<string, HeldLease>();
  const keysByHolder = new Map<number, Set<string>>();
  const watched = new Set<number>();

  function letGo(holderId: number, key: string): void {
    keysByHolder.get(holderId)?.delete(key);
    const entry = held.get(key);
    if (entry === undefined || !entry.holders.delete(holderId) || entry.holders.size > 0) return;
    held.delete(key);
    forward.release(entry.projectUrl, entry.lease);
  }

  function letGoAll(holderId: number): void {
    for (const key of keysByHolder.get(holderId) ?? []) letGo(holderId, key);
    keysByHolder.delete(holderId);
  }

  function watch(sender: LeaseWebContents): void {
    if (watched.has(sender.id)) return;
    watched.add(sender.id);
    const holderId = sender.id;
    sender.once('destroyed', () => {
      watched.delete(holderId);
      letGoAll(holderId);
    });
    sender.on('did-navigate', () => letGoAll(holderId));
    sender.on('render-process-gone', () => letGoAll(holderId));
  }

  function hold(holderId: number, brainUrl: string, lease: LinkLease): void {
    const key = heldKey(brainUrl, lease);
    const keys = keysByHolder.get(holderId) ?? new Set<string>();
    keys.add(key);
    keysByHolder.set(holderId, keys);
    const entry = held.get(key);
    if (entry !== undefined) {
      entry.holders.add(holderId);
      return;
    }
    held.set(key, { projectUrl: brainUrl, lease, holders: new Set([holderId]) });
    forward.lease(brainUrl, lease);
  }

  return {
    decide(sender, shownBrainUrl, raw) {
      const request = parseLeaseRequest(raw);
      if (request === null) return { ok: false, reason: 'invalid-request' };
      const { projectUrl: brainUrl, lease } = request;
      if (request.action === 'release') {
        letGo(sender.id, heldKey(brainUrl, lease));
        return { ok: true };
      }
      if (brainUrl !== shownBrainUrl) return { ok: false, reason: 'not-cloud-window' };
      watch(sender);
      hold(sender.id, brainUrl, lease);
      return { ok: true };
    },
  };
}
