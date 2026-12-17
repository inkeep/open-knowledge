import type {
  CloudAssetFileStatus,
  CloudAssetRoot,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent, UploadFileStatus } from '@inkeep/openknowledge-daemon';

export interface AssetStatusWindow {
  readonly id: number;
  send(event: CloudAssetStatusEvent): void;
}

export interface AssetStatusRelayDeps {
  readonly windows: () => Iterable<AssetStatusWindow>;
  readonly brainOf: (windowId: number) => string | null;
  readonly onCreatedDelivered?: (brainUrl: string, relPath: string) => void;
}

export interface AssetStatusRelay {
  observe(brainUrl: string, event: DaemonEvent, root: CloudAssetRoot): void;
  removed(brainUrl: string, relPath: string): void;
  forget(brainUrl: string, root: CloudAssetRoot): void;
  seed(brainUrl: string | null): readonly CloudAssetStatusEntry[];
  tracked(brainUrl: string, relPath: string): boolean;
  trackedPaths(brainUrl: string): readonly string[];
}

export function createAssetStatusRelay(deps: AssetStatusRelayDeps): AssetStatusRelay {
  const entriesByBrain = new Map<string, Map<string, CloudAssetStatusEntry>>();

  function deliver(brainUrl: string, event: CloudAssetStatusEvent): number {
    let delivered = 0;
    for (const window of deps.windows()) {
      if (deps.brainOf(window.id) !== brainUrl) continue;
      window.send(event);
      delivered += 1;
    }
    return delivered;
  }

  function remember(brainUrl: string, event: CloudAssetStatusEvent): void {
    const entries = entriesByBrain.get(brainUrl) ?? new Map<string, CloudAssetStatusEntry>();
    if (event.kind === 'status' || (event.kind === 'created' && !event.deduped)) {
      entries.set(event.relPath, event);
    } else {
      entries.delete(event.relPath);
    }
    if (entries.size === 0) entriesByBrain.delete(brainUrl);
    else entriesByBrain.set(brainUrl, entries);
  }

  function relay(brainUrl: string, event: CloudAssetStatusEvent): void {
    remember(brainUrl, event);
    const delivered = deliver(brainUrl, event);
    if (event.kind === 'created' && delivered > 0) {
      deps.onCreatedDelivered?.(brainUrl, event.relPath);
    }
  }

  return {
    observe(brainUrl, event, root) {
      const status = assetStatusEvent(event, root);
      if (status !== null) relay(brainUrl, status);
    },
    removed(brainUrl, relPath) {
      relay(brainUrl, { kind: 'removed', relPath });
    },
    forget(brainUrl, root) {
      const entries = entriesByBrain.get(brainUrl);
      if (entries === undefined) return;
      const forgotten = [...entries.values()].filter((entry) => entry.root === root);
      for (const entry of forgotten) {
        relay(brainUrl, { kind: 'removed', relPath: entry.relPath });
      }
    },
    seed(brainUrl) {
      if (brainUrl === null) return [];
      const entries = entriesByBrain.get(brainUrl);
      if (entries === undefined) return [];
      return [...entries.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
    },
    tracked(brainUrl, relPath) {
      return entriesByBrain.get(brainUrl)?.has(relPath) ?? false;
    },
    trackedPaths(brainUrl) {
      return [...(entriesByBrain.get(brainUrl)?.keys() ?? [])].sort();
    },
  };
}

function assetStatusEvent(event: DaemonEvent, root: CloudAssetRoot): CloudAssetStatusEvent | null {
  switch (event.kind) {
    case 'upload-status':
      if (event.status.kind === 'gone') return { kind: 'removed', relPath: event.relPath };
      return { kind: 'status', relPath: event.relPath, root, status: fileStatus(event.status) };
    case 'upload-created':
      return {
        kind: 'created',
        relPath: event.relPath,
        root,
        reservedPath: event.reservedPath,
        uploadId: event.uploadId,
        deduped: event.deduped,
      };
    case 'upload-settled':
      return { kind: 'settled', relPath: event.relPath, finalPath: event.finalPath };
    default:
      return null;
  }
}

function fileStatus(
  status: Exclude<UploadFileStatus, { readonly kind: 'gone' }>,
): CloudAssetFileStatus {
  switch (status.kind) {
    case 'settling':
    case 'waiting-for-connection':
    case 'pending-delete':
    case 'retrying':
      return { kind: status.kind };
    case 'pending-rename':
      return { kind: status.kind, from: status.from };
    case 'leg-paused':
      return { kind: 'leg-paused', cause: status.cause };
    case 'held':
      return status.cloudCopyKept === true
        ? { kind: 'held', reason: status.reason, cloudCopyKept: true }
        : { kind: 'held', reason: status.reason };
    default:
      return unknownStatus(status);
  }
}

function unknownStatus(status: never): never {
  throw new Error(`unknown daemon upload status: ${JSON.stringify(status)}`);
}
