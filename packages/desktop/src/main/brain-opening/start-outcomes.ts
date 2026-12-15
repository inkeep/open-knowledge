import type {
  BrainServerHolder,
  BrainServerReady,
  BrainServerStartFailure,
} from '@inkeep/openknowledge-core/server';
import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import type {
  BrainServerClientFailure,
  BrainServerStartResult,
} from '../background/client/brain-server.ts';

export type StartTargetKind = 'id' | 'folder';

export type StartOutcome =
  | { readonly kind: 'ready'; readonly ready: BrainServerReady }
  | {
      readonly kind: 'failed';
      readonly failure: BrainOpenFailure;
      readonly holder: BrainServerHolder | null;
    }
  | { readonly kind: 'database-missing'; readonly databasePath: string }
  | { readonly kind: 'wait-for-background' }
  | { readonly kind: 'older-server-stopping' }
  | { readonly kind: 'stopped' };

function failed(failure: BrainOpenFailure, holder: BrainServerHolder | null = null): StartOutcome {
  return { kind: 'failed', failure, holder };
}

function startFailureOutcome(
  failure: BrainServerStartFailure,
  target: StartTargetKind,
): StartOutcome {
  switch (failure.kind) {
    case 'other-channel-holder':
      return failed(
        { kind: 'held-by-another-app', message: failure.message, canStopHolder: true },
        { pid: failure.holderPid, channel: failure.holderChannel },
      );
    case 'stale-lock-holder':
      return failed(
        { kind: 'held-by-another-app', message: failure.message, canStopHolder: true },
        { pid: failure.holderPid, channel: failure.holderChannel },
      );
    case 'holder-changed':
    case 'holder-stop-refused':
      return failed({
        kind: 'held-by-another-app',
        message: failure.message,
        canStopHolder: false,
      });
    case 'older-server-stopping':
      return { kind: 'older-server-stopping' };
    case 'start-timeout':
    case 'crash-loop':
    case 'spawn-error':
      return failed({ kind: 'could-not-start', message: failure.message });
    case 'project-folder-copy':
    case 'project-open-elsewhere':
    case 'project-open-refused':
      return failed({ kind: 'cannot-open', message: failure.message });
    case 'project-not-found':
      return target === 'id'
        ? failed({ kind: 'not-on-this-computer', message: failure.message })
        : failed({ kind: 'cannot-open', message: failure.message });
    case 'project-folder-missing':
    case 'project-folder-changed':
      return failed({ kind: 'folder-not-found', folder: failure.folder });
    case 'project-converted':
      return failed({ kind: 'moved-to-cloud', conversion: failure.conversion });
    case 'project-database-missing':
      return target === 'folder'
        ? { kind: 'database-missing', databasePath: failure.databasePath }
        : failed({ kind: 'cannot-open', message: failure.message });
    case 'canceled':
      return { kind: 'stopped' };
  }
}

function clientFailureOutcome(failure: BrainServerClientFailure): StartOutcome {
  switch (failure.kind) {
    case 'background-unavailable':
    case 'background-disconnected':
      return { kind: 'wait-for-background' };
    case 'background-outdated':
    case 'background-refused':
    case 'reply-unreadable':
      return failed({ kind: 'background-process-needs-you' });
  }
}

const CLIENT_FAILURE_KINDS: ReadonlySet<string> = new Set<BrainServerClientFailure['kind']>([
  'background-unavailable',
  'background-disconnected',
  'background-outdated',
  'background-refused',
  'reply-unreadable',
]);

function isClientFailure(
  failure: BrainServerStartFailure | BrainServerClientFailure,
): failure is BrainServerClientFailure {
  return CLIENT_FAILURE_KINDS.has(failure.kind);
}

export function startOutcome(
  result: BrainServerStartResult,
  target: StartTargetKind,
): StartOutcome {
  if (result.kind === 'ready') return { kind: 'ready', ready: result };
  const { failure } = result;
  return isClientFailure(failure)
    ? clientFailureOutcome(failure)
    : startFailureOutcome(failure, target);
}

export function waitsForBackground(result: BrainServerStartResult): boolean {
  return (
    result.kind === 'failed' &&
    (result.failure.kind === 'background-unavailable' ||
      result.failure.kind === 'background-disconnected')
  );
}

export function localServerOrigin(ready: BrainServerReady): string {
  return `http://127.0.0.1:${ready.server.port}`;
}
