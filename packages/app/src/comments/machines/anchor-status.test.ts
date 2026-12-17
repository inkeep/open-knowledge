import { describe, expect, test } from 'vitest';
import {
  COMMENT_ANCHOR_PRESENTATION,
  type CommentAnchorPresentation,
  type CommentAnchorStatus,
  type DerivedCommentAnchor,
  deriveSavedCommentAnchor,
} from './anchor-status';
import type { SavedPassageState } from './saved-passage-machine';

const kept = { kind: 'current', text: 'kept passage' } as const;

describe('saved anchor status', () => {
  const cases: ReadonlyArray<readonly [string, SavedPassageState, DerivedCommentAnchor]> = [
    ['nothing read yet', { kind: 'unread' }, { anchorState: 'loading', anchorText: null }],
    [
      'listed and still in the page',
      { kind: 'listed', passage: kept },
      { anchorState: 'attached', anchorText: 'kept passage' },
    ],
    [
      'an unfamiliar passage stays visible without a selectable anchor',
      { kind: 'listed', passage: { kind: 'unknown', raw: { kind: 'region' } } },
      { anchorState: 'unsupported', anchorText: null },
    ],
    [
      'listed and gone from the page',
      { kind: 'listed', passage: { kind: 'lost', reason: null } },
      { anchorState: 'context-lost', anchorText: null },
    ],
    [
      'read and still in the page',
      { kind: 'read', passage: kept },
      { anchorState: 'attached', anchorText: 'kept passage' },
    ],
    [
      'read and gone from the page',
      { kind: 'read', passage: { kind: 'lost', reason: null } },
      { anchorState: 'context-lost', anchorText: null },
    ],
    [
      'reading for the first time',
      { kind: 'reading', previous: null },
      { anchorState: 'loading', anchorText: null },
    ],
    [
      'reading again after a passage',
      { kind: 'reading', previous: kept },
      { anchorState: 'loading', anchorText: 'kept passage' },
    ],
    [
      'reading again after a lost passage',
      { kind: 'reading', previous: { kind: 'lost', reason: null } },
      { anchorState: 'loading', anchorText: null },
    ],
    [
      'failed with no passage before',
      { kind: 'failed', previous: null },
      { anchorState: 'unavailable', anchorText: null },
    ],
    [
      'failed after a passage',
      { kind: 'failed', previous: kept },
      { anchorState: 'unavailable', anchorText: 'kept passage' },
    ],
  ];

  test.each(cases)('%s', (_name, state, expected) => {
    expect(deriveSavedCommentAnchor(state)).toEqual(expected);
  });
});

describe('anchor presentation', () => {
  const EXPECTED: Record<CommentAnchorStatus, CommentAnchorPresentation> = {
    attached: { section: 'placed', selectable: true, replaceable: false, retryable: false },
    ambiguous: { section: 'placed', selectable: true, replaceable: true, retryable: false },
    'context-lost': { section: 'lost', selectable: true, replaceable: true, retryable: false },
    unsupported: { section: 'pending', selectable: false, replaceable: false, retryable: false },
    loading: { section: 'pending', selectable: false, replaceable: false, retryable: false },
    unavailable: { section: 'pending', selectable: false, replaceable: false, retryable: true },
  };

  test('repeated text stays with the placed comments and can be placed again', () => {
    expect(COMMENT_ANCHOR_PRESENTATION).toEqual(EXPECTED);
  });
});
