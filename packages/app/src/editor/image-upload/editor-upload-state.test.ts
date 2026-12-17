import { describe, expect, test } from 'vitest';
import type { CloudUploadResult } from './cloud-upload-queue.ts';
import {
  EDITOR_UPLOAD_START,
  type EditorUploadEffect,
  type EditorUploadEvent,
  type EditorUploadState,
  transitionEditorUpload,
} from './editor-upload-state.ts';

const link = { path: 'docs/a.png', src: 'a.png', deduped: false } as const;
const failedUpload = {
  kind: 'failed',
  failure: { kind: 'internal' },
  copy: { title: 'a.png was not uploaded.' },
} as const satisfies CloudUploadResult;
const doneUpload = { kind: 'done', ...link } as const satisfies CloudUploadResult;

const events = {
  waiting: { kind: 'waiting', waiting: true },
  reconnected: { kind: 'waiting', waiting: false },
  linkReady: { kind: 'link-ready', link },
  linkMoved: { kind: 'link-moved', path: 'docs/a-1.png' },
  cancelled: { kind: 'cancelled' },
  editorDestroyed: { kind: 'editor-destroyed', cause: 'closed' },
  editorRenamed: { kind: 'editor-destroyed', cause: 'renamed' },
  done: { kind: 'settled', result: doneUpload },
  failed: { kind: 'settled', result: failedUpload },
  cancelledResult: { kind: 'settled', result: { kind: 'cancelled' } },
  ended: { kind: 'settled', result: { kind: 'ended' } },
} satisfies Record<string, EditorUploadEvent>;

type EventName = keyof typeof events;

const skeleton: EditorUploadState = EDITOR_UPLOAD_START;
const skeletonWaiting: EditorUploadState = { kind: 'skeleton', waiting: true };
const leftPage: EditorUploadState = { kind: 'off-page', cause: 'closed' };
const pageRenamed: EditorUploadState = { kind: 'off-page', cause: 'renamed' };
const linked: EditorUploadState = { kind: 'linked', path: 'docs/a.png', attached: true };
const linkedDetached: EditorUploadState = { kind: 'linked', path: 'docs/a.png', attached: false };
const none: EditorUploadEffect = { kind: 'none' };

describe('the editor insert flow of a cloud upload', () => {
  test.each<{
    readonly from: string;
    readonly state: EditorUploadState;
    readonly event: EventName;
    readonly to: EditorUploadState;
    readonly effect: EditorUploadEffect;
  }>([
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'waiting',
      to: skeletonWaiting,
      effect: { kind: 'show-skeleton', waiting: true },
    },
    {
      from: 'a waiting skeleton',
      state: skeletonWaiting,
      event: 'reconnected',
      to: skeleton,
      effect: { kind: 'show-skeleton', waiting: false },
    },
    { from: 'a skeleton', state: skeleton, event: 'reconnected', to: skeleton, effect: none },
    {
      from: 'a waiting skeleton',
      state: skeletonWaiting,
      event: 'waiting',
      to: skeletonWaiting,
      effect: none,
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'linkReady',
      to: linked,
      effect: { kind: 'insert-link', link },
    },
    {
      from: 'a waiting skeleton',
      state: skeletonWaiting,
      event: 'linkReady',
      to: linked,
      effect: { kind: 'insert-link', link },
    },
    { from: 'a skeleton', state: skeleton, event: 'linkMoved', to: skeleton, effect: none },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'cancelled',
      to: skeleton,
      effect: { kind: 'clear-page' },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'editorDestroyed',
      to: leftPage,
      effect: { kind: 'cancel-upload' },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'editorRenamed',
      to: pageRenamed,
      effect: { kind: 'cancel-upload' },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'done',
      to: { kind: 'settled', outcome: 'done' },
      effect: { kind: 'release' },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'failed',
      to: { kind: 'settled', outcome: 'failed' },
      effect: { kind: 'fail-in-page', failed: failedUpload },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'cancelledResult',
      to: { kind: 'settled', outcome: 'cancelled' },
      effect: { kind: 'release' },
    },
    {
      from: 'a skeleton',
      state: skeleton,
      event: 'ended',
      to: { kind: 'settled', outcome: 'ended' },
      effect: { kind: 'release' },
    },
    { from: 'a page left', state: leftPage, event: 'waiting', to: leftPage, effect: none },
    { from: 'a page left', state: leftPage, event: 'linkReady', to: leftPage, effect: none },
    { from: 'a page left', state: leftPage, event: 'linkMoved', to: leftPage, effect: none },
    { from: 'a page left', state: leftPage, event: 'cancelled', to: leftPage, effect: none },
    { from: 'a page left', state: leftPage, event: 'editorDestroyed', to: leftPage, effect: none },
    {
      from: 'a page left',
      state: leftPage,
      event: 'cancelledResult',
      to: { kind: 'settled', outcome: 'off-page' },
      effect: { kind: 'tell-cancelled', cause: 'closed' },
    },
    {
      from: 'a page left',
      state: leftPage,
      event: 'failed',
      to: { kind: 'settled', outcome: 'failed' },
      effect: { kind: 'fail-off-page', failed: failedUpload },
    },
    {
      from: 'a page left',
      state: leftPage,
      event: 'done',
      to: { kind: 'settled', outcome: 'done' },
      effect: none,
    },
    {
      from: 'a page left',
      state: leftPage,
      event: 'ended',
      to: { kind: 'settled', outcome: 'ended' },
      effect: none,
    },
    {
      from: 'a renamed page',
      state: pageRenamed,
      event: 'editorRenamed',
      to: pageRenamed,
      effect: none,
    },
    {
      from: 'a renamed page',
      state: pageRenamed,
      event: 'cancelledResult',
      to: { kind: 'settled', outcome: 'off-page' },
      effect: { kind: 'tell-cancelled', cause: 'renamed' },
    },
    {
      from: 'a renamed page',
      state: pageRenamed,
      event: 'failed',
      to: { kind: 'settled', outcome: 'failed' },
      effect: { kind: 'fail-off-page', failed: failedUpload },
    },
    {
      from: 'a renamed page',
      state: pageRenamed,
      event: 'done',
      to: { kind: 'settled', outcome: 'done' },
      effect: none,
    },
    { from: 'a link', state: linked, event: 'waiting', to: linked, effect: none },
    { from: 'a link', state: linked, event: 'linkReady', to: linked, effect: none },
    {
      from: 'a link',
      state: linked,
      event: 'linkMoved',
      to: { kind: 'linked', path: 'docs/a-1.png', attached: true },
      effect: { kind: 'retarget-link', from: 'docs/a.png', to: 'docs/a-1.png' },
    },
    {
      from: 'a link',
      state: linked,
      event: 'cancelled',
      to: linked,
      effect: { kind: 'clear-page', linkPath: 'docs/a.png' },
    },
    { from: 'a link', state: linked, event: 'editorDestroyed', to: linkedDetached, effect: none },
    { from: 'a link', state: linked, event: 'editorRenamed', to: linkedDetached, effect: none },
    {
      from: 'a link',
      state: linked,
      event: 'done',
      to: { kind: 'settled', outcome: 'done' },
      effect: { kind: 'release' },
    },
    {
      from: 'a link',
      state: linked,
      event: 'failed',
      to: { kind: 'settled', outcome: 'failed' },
      effect: { kind: 'fail-in-page', failed: failedUpload, linkPath: 'docs/a.png' },
    },
    {
      from: 'a link',
      state: linked,
      event: 'cancelledResult',
      to: { kind: 'settled', outcome: 'cancelled' },
      effect: { kind: 'release' },
    },
    {
      from: 'a link',
      state: linked,
      event: 'ended',
      to: { kind: 'settled', outcome: 'ended' },
      effect: { kind: 'release' },
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'waiting',
      to: linkedDetached,
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'linkMoved',
      to: { kind: 'linked', path: 'docs/a-1.png', attached: false },
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'cancelled',
      to: linkedDetached,
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'editorDestroyed',
      to: linkedDetached,
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'done',
      to: { kind: 'settled', outcome: 'done' },
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'failed',
      to: { kind: 'settled', outcome: 'failed' },
      effect: { kind: 'fail-off-page', failed: failedUpload },
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'cancelledResult',
      to: { kind: 'settled', outcome: 'cancelled' },
      effect: none,
    },
    {
      from: 'a detached link',
      state: linkedDetached,
      event: 'ended',
      to: { kind: 'settled', outcome: 'ended' },
      effect: none,
    },
  ])('$from + $event', ({ state, event, to, effect }) => {
    expect(transitionEditorUpload(state, events[event])).toEqual({ state: to, effect });
  });

  test('a link moved to the path it already has changes nothing', () => {
    expect(transitionEditorUpload(linked, { kind: 'link-moved', path: 'docs/a.png' })).toEqual({
      state: linked,
      effect: none,
    });
  });

  const settled: readonly EditorUploadState[] = [
    { kind: 'settled', outcome: 'done' },
    { kind: 'settled', outcome: 'failed' },
    { kind: 'settled', outcome: 'off-page' },
  ];
  test.each(
    settled.flatMap((state) =>
      Object.entries(events).map(([name, event]) => ({
        outcome: state.kind === 'settled' ? state.outcome : '',
        state,
        name,
        event,
      })),
    ),
  )('a $outcome upload ignores $name', ({ state, event }) => {
    expect(transitionEditorUpload(state, event)).toEqual({ state, effect: none });
  });
});
