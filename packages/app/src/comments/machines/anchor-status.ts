import { useEffect, useState } from 'react';
import type { SavedPassageState } from './saved-passage-machine';
import { type CommentsTransitionTracker, trackCommentsTransitions } from './transition-telemetry';

export type CommentLiveAnchorStatus = 'attached' | 'ambiguous' | 'context-lost' | 'unsupported';

export type CommentAnchorStatus = CommentLiveAnchorStatus | 'loading' | 'unavailable';

export type CommentAnchorSection = 'placed' | 'pending' | 'lost';

export interface CommentAnchorPresentation {
  readonly section: CommentAnchorSection;
  readonly selectable: boolean;
  readonly replaceable: boolean;
  readonly retryable: boolean;
}

export const COMMENT_ANCHOR_PRESENTATION: Readonly<
  Record<CommentAnchorStatus, CommentAnchorPresentation>
> = {
  attached: { section: 'placed', selectable: true, replaceable: false, retryable: false },
  ambiguous: { section: 'placed', selectable: true, replaceable: true, retryable: false },
  'context-lost': { section: 'lost', selectable: true, replaceable: true, retryable: false },
  unsupported: { section: 'pending', selectable: false, replaceable: false, retryable: false },
  loading: { section: 'pending', selectable: false, replaceable: false, retryable: false },
  unavailable: { section: 'pending', selectable: false, replaceable: false, retryable: true },
};

export interface DerivedCommentAnchor {
  readonly anchorState: CommentAnchorStatus;
  readonly anchorText: string | null;
}

export function deriveSavedCommentAnchor(state: SavedPassageState): DerivedCommentAnchor {
  switch (state.kind) {
    case 'listed':
    case 'read':
      if (state.passage.kind === 'unknown') return { anchorState: 'unsupported', anchorText: null };
      if (state.passage.kind === 'current')
        return { anchorState: 'attached', anchorText: state.passage.text };
      return {
        anchorState: state.passage.reason === 'ambiguous' ? 'ambiguous' : 'context-lost',
        anchorText: null,
      };
    case 'unread':
      return { anchorState: 'loading', anchorText: null };
    case 'reading':
      return {
        anchorState: 'loading',
        anchorText: state.previous?.kind === 'current' ? state.previous.text : null,
      };
    case 'failed':
      return {
        anchorState: 'unavailable',
        anchorText: state.previous?.kind === 'current' ? state.previous.text : null,
      };
  }
}

export interface ReportedCommentAnchor {
  readonly threadId: string;
  readonly anchorState: CommentAnchorStatus;
}

export function useReportedCommentAnchors(anchors: readonly ReportedCommentAnchor[]): void {
  const [trackers] = useState(
    () => new Map<string, CommentsTransitionTracker<CommentAnchorStatus, 'derived'>>(),
  );
  useEffect(() => {
    const shown = new Set<string>();
    for (const { threadId, anchorState } of anchors) {
      shown.add(threadId);
      let tracker = trackers.get(threadId);
      if (tracker === undefined) {
        tracker = trackCommentsTransitions<CommentAnchorStatus, 'derived'>('anchor_status');
        trackers.set(threadId, tracker);
      }
      tracker.enter(anchorState, 'derived');
    }
    for (const threadId of trackers.keys()) if (!shown.has(threadId)) trackers.delete(threadId);
  });
}
