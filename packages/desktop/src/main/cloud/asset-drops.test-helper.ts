import { createHash } from 'node:crypto';
import type { CloudAssetDrops } from '../state-store.ts';
import { type AssetRemoveGate, assetRemoveGate, createAssetDropRegistry } from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';

export interface PendingDrops {
  readonly gate: (brainUrl: string, relPath: string) => AssetRemoveGate;
  pending(brainUrl: string, relPath: string, bytes: string | Uint8Array): void;
}

export function pendingDrops(): PendingDrops {
  let stored: CloudAssetDrops = {};
  const relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
  const drops = createAssetDropRegistry({
    load: () => stored,
    save: (next) => {
      stored = next;
    },
    tracked: relay.tracked,
  });
  return {
    gate: assetRemoveGate({ relay, drops }),
    pending(brainUrl, relPath, bytes) {
      const content = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
      drops.written({
        projectUrl: brainUrl,
        relPath,
        sha256: createHash('sha256').update(content).digest('hex'),
        deduped: false,
        root: { kind: 'folder', folder: '/bound' },
      });
      relay.observe(
        brainUrl,
        { kind: 'upload-status', relPath, status: { kind: 'settling' } },
        'folder',
      );
    },
  };
}
