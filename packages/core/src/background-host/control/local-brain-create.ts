import type { BrainServerStartFailure, BrainServerStartFailureKind } from './brain-server.ts';

export type LocalBrainSource = 'new' | 'existing';

export interface CreateLocalBrainRequest {
  readonly source: LocalBrainSource;
  readonly folder: string;
  readonly name?: string;
  readonly cwd?: string;
}

export type CreateLocalBrainRefusal =
  | 'folder-not-absolute'
  | 'folder-missing'
  | 'not-a-folder'
  | 'folder-unreadable'
  | 'folder-not-created'
  | 'folder-not-empty'
  | 'inside-brain'
  | 'unsafe-location'
  | 'brain-files-missing'
  | 'brain-unavailable'
  | 'folder-check-unavailable'
  | 'open-failed';

const TRANSIENT_START_FAILURE = {
  'other-channel-holder': false,
  'stale-lock-holder': false,
  'older-server-stopping': true,
  'start-timeout': true,
  'project-database-missing': false,
  'project-folder-copy': false,
  'project-open-elsewhere': false,
  'project-open-refused': false,
  'project-not-found': false,
  'project-folder-missing': false,
  'project-folder-changed': false,
  'project-converted': false,
  'crash-loop': true,
  'spawn-error': false,
  canceled: true,
  'holder-changed': true,
  'holder-stop-refused': false,
} as const satisfies Record<BrainServerStartFailureKind, boolean>;

export function isTransientStartFailure(failure: Pick<BrainServerStartFailure, 'kind'>): boolean {
  return TRANSIENT_START_FAILURE[failure.kind];
}

export interface CreatedLocalBrain {
  readonly id: string;
  readonly alias: string;
  readonly qualifiedName: string;
  readonly folder: string;
  readonly name: string;
}

export type CreateLocalBrainReply =
  | { readonly kind: 'created'; readonly brain: CreatedLocalBrain }
  | {
      readonly kind: 'already-a-brain';
      readonly brain: CreatedLocalBrain;
      readonly message?: string;
    }
  | {
      readonly kind: 'opening';
      readonly folder: string;
      readonly brain?: CreatedLocalBrain;
      readonly message: string;
    }
  | {
      readonly kind: 'refused';
      readonly reason: CreateLocalBrainRefusal;
      readonly message: string;
      readonly failure?: BrainServerStartFailureKind;
    };
