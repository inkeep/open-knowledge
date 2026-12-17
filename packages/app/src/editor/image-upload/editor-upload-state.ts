import type { EditorTeardownCause } from '../editor-teardown.ts';
import type { CloudUploadResult } from './cloud-upload-queue.ts';
import type { CloudUploadLink } from './cloud-upload-queue-state.ts';

export type EditorUploadOutcome = CloudUploadResult['kind'];

type FailedUpload = Extract<CloudUploadResult, { readonly kind: 'failed' }>;

export type EditorUploadState =
  | { readonly kind: 'skeleton'; readonly waiting: boolean }
  | { readonly kind: 'off-page'; readonly cause: EditorTeardownCause }
  | { readonly kind: 'linked'; readonly path: string; readonly attached: boolean }
  | { readonly kind: 'settled'; readonly outcome: EditorUploadOutcome | 'off-page' };

export type EditorUploadEvent =
  | { readonly kind: 'waiting'; readonly waiting: boolean }
  | { readonly kind: 'link-ready'; readonly link: CloudUploadLink }
  | { readonly kind: 'link-moved'; readonly path: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'editor-destroyed'; readonly cause: EditorTeardownCause }
  | { readonly kind: 'settled'; readonly result: CloudUploadResult };

export type EditorUploadEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'show-skeleton'; readonly waiting: boolean }
  | { readonly kind: 'insert-link'; readonly link: CloudUploadLink }
  | { readonly kind: 'retarget-link'; readonly from: string; readonly to: string }
  | { readonly kind: 'clear-page'; readonly linkPath?: string }
  | { readonly kind: 'cancel-upload' }
  | { readonly kind: 'release' }
  | { readonly kind: 'fail-in-page'; readonly failed: FailedUpload; readonly linkPath?: string }
  | { readonly kind: 'fail-off-page'; readonly failed: FailedUpload }
  | { readonly kind: 'tell-cancelled'; readonly cause: EditorTeardownCause };

export interface EditorUploadStep {
  readonly state: EditorUploadState;
  readonly effect: EditorUploadEffect;
}

export const EDITOR_UPLOAD_START: EditorUploadState = { kind: 'skeleton', waiting: false };

const NONE: EditorUploadEffect = { kind: 'none' };

function step(state: EditorUploadState, effect: EditorUploadEffect = NONE): EditorUploadStep {
  return { state, effect };
}

function fromSkeleton(
  state: Extract<EditorUploadState, { readonly kind: 'skeleton' }>,
  event: EditorUploadEvent,
): EditorUploadStep {
  switch (event.kind) {
    case 'waiting':
      return event.waiting === state.waiting
        ? step(state)
        : step(
            { kind: 'skeleton', waiting: event.waiting },
            {
              kind: 'show-skeleton',
              waiting: event.waiting,
            },
          );
    case 'link-ready':
      return step(
        { kind: 'linked', path: event.link.path, attached: true },
        { kind: 'insert-link', link: event.link },
      );
    case 'link-moved':
      return step(state);
    case 'cancelled':
      return step(state, { kind: 'clear-page' });
    case 'editor-destroyed':
      return step({ kind: 'off-page', cause: event.cause }, { kind: 'cancel-upload' });
    case 'settled':
      return event.result.kind === 'failed'
        ? step(
            { kind: 'settled', outcome: 'failed' },
            { kind: 'fail-in-page', failed: event.result },
          )
        : step({ kind: 'settled', outcome: event.result.kind }, { kind: 'release' });
    default:
      return event satisfies never;
  }
}

function fromOffPage(
  state: Extract<EditorUploadState, { readonly kind: 'off-page' }>,
  event: EditorUploadEvent,
): EditorUploadStep {
  if (event.kind !== 'settled') return step(state);
  const result = event.result;
  switch (result.kind) {
    case 'cancelled':
      return step(
        { kind: 'settled', outcome: 'off-page' },
        { kind: 'tell-cancelled', cause: state.cause },
      );
    case 'failed':
      return step(
        { kind: 'settled', outcome: 'failed' },
        { kind: 'fail-off-page', failed: result },
      );
    case 'done':
    case 'ended':
      return step({ kind: 'settled', outcome: result.kind });
    default:
      return result satisfies never;
  }
}

function fromLinked(
  state: Extract<EditorUploadState, { readonly kind: 'linked' }>,
  event: EditorUploadEvent,
): EditorUploadStep {
  switch (event.kind) {
    case 'waiting':
    case 'link-ready':
      return step(state);
    case 'link-moved':
      return event.path === state.path
        ? step(state)
        : step(
            { ...state, path: event.path },
            state.attached ? { kind: 'retarget-link', from: state.path, to: event.path } : NONE,
          );
    case 'cancelled':
      return step(state, state.attached ? { kind: 'clear-page', linkPath: state.path } : NONE);
    case 'editor-destroyed':
      return step({ ...state, attached: false });
    case 'settled': {
      const result = event.result;
      if (result.kind === 'failed')
        return step(
          { kind: 'settled', outcome: 'failed' },
          state.attached
            ? { kind: 'fail-in-page', failed: result, linkPath: state.path }
            : { kind: 'fail-off-page', failed: result },
        );
      return step(
        { kind: 'settled', outcome: result.kind },
        state.attached ? { kind: 'release' } : NONE,
      );
    }
    default:
      return event satisfies never;
  }
}

export function transitionEditorUpload(
  state: EditorUploadState,
  event: EditorUploadEvent,
): EditorUploadStep {
  switch (state.kind) {
    case 'skeleton':
      return fromSkeleton(state, event);
    case 'off-page':
      return fromOffPage(state, event);
    case 'linked':
      return fromLinked(state, event);
    case 'settled':
      return step(state);
    default:
      return state satisfies never;
  }
}
