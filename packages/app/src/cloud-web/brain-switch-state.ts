import { shellBrainPath } from './shell-paths';

export interface BrainNavigationTarget {
  readonly workspace: string;
  readonly brain: string;
  readonly name: string;
  readonly focus: 'stay' | 'heading' | 'files';
  readonly hash?: string;
  readonly keepsShownPage?: boolean;
  readonly settingsSection?: string;
  readonly returnFocusTo?: HTMLElement | null;
  readonly onAccepted?: () => void;
  readonly checksBeforeLeaving?: boolean;
}

export interface BrainSwitchTarget extends BrainNavigationTarget {
  readonly refreshBrains: () => unknown;
}

export interface BrainSwitchFailure {
  readonly target: BrainSwitchTarget;
  readonly reason: 'refused' | 'unreachable';
  readonly shownOn: string | null;
  readonly leftFrom: string;
}

export type BrainSwitchStatus =
  | { readonly kind: 'opening'; readonly brainPath: string; readonly name: string }
  | { readonly kind: 'opened'; readonly brainPath: string; readonly name: string }
  | { readonly kind: 'unavailable'; readonly brainPath: string; readonly name: string };

export type Arrival =
  | { readonly kind: 'project'; readonly name: string }
  | { readonly kind: 'page' }
  | { readonly kind: 'unopened' };

export interface UploadsPrompt {
  readonly name: string;
  readonly leaving: string;
  readonly answer: (choice: 'keep' | 'stop') => void;
}

export interface SwitchMarker {
  readonly brainPath: string;
  readonly attempt: number;
}

export interface WorkspaceMarker {
  readonly workspace: string;
  readonly attempt: number;
}

export type SwitchAnnouncement =
  | { readonly kind: 'silent' }
  | {
      readonly kind: 'saying';
      readonly status: BrainSwitchStatus;
      readonly attempt: number | null;
    };

export type SwitchFailureNotice =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'failed';
      readonly failure: BrainSwitchFailure;
      readonly page: 'arriving' | 'shown';
    };

export interface BrainSwitchState {
  readonly failure: SwitchFailureNotice;
  readonly pending: SwitchMarker | null;
  readonly pendingWorkspace: WorkspaceMarker | null;
  readonly announcement: SwitchAnnouncement;
  readonly uploadsPrompt: UploadsPrompt | null;
}

export type BrainSwitchEvent =
  | { readonly kind: 'attempt-began'; readonly attempt: number }
  | { readonly kind: 'failure-cleared' }
  | {
      readonly kind: 'workspace-switch-began';
      readonly attempt: number;
      readonly workspace: string;
      readonly homePath: string;
      readonly name: string;
    }
  | {
      readonly kind: 'project-opening';
      readonly attempt: number;
      readonly brainPath: string;
      readonly name: string;
    }
  | {
      readonly kind: 'switch-failed';
      readonly failure: BrainSwitchFailure;
    }
  | { readonly kind: 'markers-released'; readonly attempt: number; readonly keepStatus: boolean }
  | { readonly kind: 'uploads-asked'; readonly prompt: UploadsPrompt }
  | { readonly kind: 'uploads-answered' }
  | {
      readonly kind: 'opening-noted';
      readonly brainPath: string;
      readonly name: string;
      readonly openBrain: string | null;
    }
  | { readonly kind: 'scope-moved'; readonly shown: string | null }
  | { readonly kind: 'failure-dismissed' }
  | { readonly kind: 'page-resolved'; readonly pathname: string }
  | { readonly kind: 'reset' };

export const IDLE_BRAIN_SWITCH: BrainSwitchState = {
  failure: { kind: 'none' },
  pending: null,
  pendingWorkspace: null,
  announcement: { kind: 'silent' },
  uploadsPrompt: null,
};

const NO_FAILURE: SwitchFailureNotice = { kind: 'none' };
const SILENT: SwitchAnnouncement = { kind: 'silent' };

export function targetBrainPath(target: BrainNavigationTarget): string {
  return shellBrainPath(target.workspace, target.brain);
}

function shownPath(pathname: string): string {
  return pathname.replace(/\/$/, '');
}

function releaseOwned(
  state: BrainSwitchState,
  owned: (attempt: number) => boolean,
  keepStatus: boolean,
): BrainSwitchState {
  const { pending, pendingWorkspace, announcement } = state;
  const releaseStatus =
    !keepStatus &&
    announcement.kind === 'saying' &&
    announcement.attempt !== null &&
    owned(announcement.attempt);
  return {
    ...state,
    pending: pending !== null && owned(pending.attempt) ? null : pending,
    pendingWorkspace:
      pendingWorkspace !== null && owned(pendingWorkspace.attempt) ? null : pendingWorkspace,
    announcement: releaseStatus ? SILENT : announcement,
  };
}

function failureAfterPage(failure: SwitchFailureNotice, pathname: string): SwitchFailureNotice {
  if (failure.kind === 'none' || failure.failure.shownOn === null) return failure;
  const page = shownPath(pathname);
  if (page === failure.failure.shownOn)
    return failure.page === 'arriving' ? { ...failure, page: 'shown' } : failure;
  if (failure.page === 'arriving' && page === shownPath(failure.failure.leftFrom)) return failure;
  return NO_FAILURE;
}

export function transitionBrainSwitch(
  state: BrainSwitchState,
  event: BrainSwitchEvent,
): BrainSwitchState {
  switch (event.kind) {
    case 'attempt-began':
      return releaseOwned(state, (owner) => owner !== event.attempt, false);
    case 'failure-cleared':
      return { ...state, failure: NO_FAILURE };
    case 'workspace-switch-began':
      return {
        ...state,
        failure: NO_FAILURE,
        pendingWorkspace: { workspace: event.workspace, attempt: event.attempt },
        announcement: {
          kind: 'saying',
          status: { kind: 'opening', brainPath: event.homePath, name: event.name },
          attempt: event.attempt,
        },
      };
    case 'project-opening':
      return {
        ...state,
        pending: { brainPath: event.brainPath, attempt: event.attempt },
        announcement: {
          kind: 'saying',
          status: { kind: 'opening', brainPath: event.brainPath, name: event.name },
          attempt: event.attempt,
        },
      };
    case 'switch-failed':
      return {
        ...state,
        failure: {
          kind: 'failed',
          failure: event.failure,
          page: event.failure.shownOn === null ? 'shown' : 'arriving',
        },
        pending: null,
        announcement: SILENT,
      };
    case 'markers-released':
      return releaseOwned(state, (owner) => owner === event.attempt, event.keepStatus);
    case 'uploads-asked':
      return { ...state, uploadsPrompt: event.prompt };
    case 'uploads-answered':
      return { ...state, uploadsPrompt: null };
    case 'opening-noted': {
      if (event.openBrain === event.brainPath) return state;
      const { announcement } = state;
      if (
        announcement.kind === 'saying' &&
        announcement.status.kind === 'opening' &&
        announcement.status.brainPath === event.brainPath
      )
        return state;
      return {
        ...state,
        announcement: {
          kind: 'saying',
          status: { kind: 'opening', brainPath: event.brainPath, name: event.name },
          attempt: null,
        },
      };
    }
    case 'scope-moved': {
      const { failure, pending } = state;
      const keepFailure =
        failure.kind === 'failed' &&
        failure.failure.shownOn !== null &&
        targetBrainPath(failure.failure.target) !== event.shown;
      return {
        ...state,
        failure: keepFailure ? failure : NO_FAILURE,
        pending: pending?.brainPath === event.shown ? null : pending,
      };
    }
    case 'failure-dismissed':
      return { ...state, failure: NO_FAILURE };
    case 'page-resolved': {
      const failure = failureAfterPage(state.failure, event.pathname);
      return failure === state.failure ? state : { ...state, failure };
    }
    case 'reset':
      return IDLE_BRAIN_SWITCH;
    default:
      return assertNeverBrainSwitchEvent(event);
  }
}

export function announceArrival(
  state: BrainSwitchState,
  {
    arrivalPath,
    arrival,
    expected,
  }: { readonly arrivalPath: string; readonly arrival: Arrival; readonly expected: boolean },
): { readonly state: BrainSwitchState; readonly announced: boolean } {
  const { announcement, pending } = state;
  if (arrival.kind !== 'project') {
    if (announcement.kind === 'silent') return { state, announced: true };
    const opensElsewhere =
      pending !== null &&
      pending.attempt === announcement.attempt &&
      pending.brainPath !== arrivalPath;
    if (opensElsewhere) return { state, announced: true };
    const switchFailed =
      arrival.kind === 'unopened' &&
      announcement.attempt !== null &&
      announcement.status.kind === 'opening' &&
      announcement.status.brainPath === arrivalPath;
    return {
      state: {
        ...state,
        announcement: switchFailed
          ? {
              kind: 'saying',
              status: {
                kind: 'unavailable',
                brainPath: arrivalPath,
                name: announcement.status.name,
              },
              attempt: announcement.attempt,
            }
          : SILENT,
      },
      announced: true,
    };
  }
  if (announcement.kind === 'silent' && !expected) return { state, announced: false };
  const name =
    announcement.kind === 'saying' && announcement.status.brainPath === arrivalPath
      ? announcement.status.name
      : arrival.name;
  return {
    state: {
      ...state,
      announcement: {
        kind: 'saying',
        status: { kind: 'opened', brainPath: arrivalPath, name },
        attempt: null,
      },
    },
    announced: true,
  };
}

export function assertNeverBrainSwitchStatus(status: never): never {
  throw new Error(`Unhandled project switch status: ${JSON.stringify(status)}`);
}

function assertNeverBrainSwitchEvent(event: never): never {
  throw new Error(`Unhandled project switch event: ${JSON.stringify(event)}`);
}
