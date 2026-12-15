import { afterEach, describe, expect, test } from 'vitest';
import {
  claimArrivalEditorFocus,
  forgetMovedArrivalPage,
  handFocusToMovedPage,
  moveArrivalEditorFocus,
  nameArrivalPage,
  requestArrivalEditorFocus,
  withdrawArrivalEditorFocus,
} from './arrival-editor-focus';

afterEach(() => {
  withdrawArrivalEditorFocus('/acme/roadmap');
  withdrawArrivalEditorFocus('/acme/other');
});

describe('focus on the page a new brain lands on', () => {
  test('is claimed once, by that page in that brain only', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'notes');

    expect(claimArrivalEditorFocus('/acme/other', 'notes')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'notes')).toEqual({ selection: null });
    expect(claimArrivalEditorFocus('/acme/roadmap', 'notes')).toBeNull();
  });

  test('takes the name the page was created under, in the brain it was asked for', () => {
    requestArrivalEditorFocus('/acme/roadmap', null);
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();

    nameArrivalPage('/acme/other', 'untitled');
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();

    nameArrivalPage('/acme/roadmap', 'untitled-2');
    nameArrivalPage('/acme/roadmap', 'later');
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
  });

  test('is withdrawn when the switch into the brain does not land', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');
    withdrawArrivalEditorFocus('/acme/other');
    withdrawArrivalEditorFocus('/acme/roadmap');

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
  });
});

describe('focus on a new page that moves to another name before its create answers', () => {
  test('a request not yet claimed follows the page to its new name', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');

    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);
    handFocusToMovedPage('/acme/roadmap', 'untitled', null);

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
  });

  test('an editor that had focus hands it and its selection to the page under its new name once', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 5, head: 5 });
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 1, head: 1 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({
      selection: { anchor: 5, head: 5 },
    });
  });

  test('an editor that did not have focus hands nothing over', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    handFocusToMovedPage('/acme/roadmap', 'untitled', null);

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });

  test('a move with no editor shown under the old name leaves nothing for a later editor of that name', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');

    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', false);
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 3, head: 3 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });

  test('a forgotten move hands nothing over', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    forgetMovedArrivalPage('untitled');
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 3, head: 3 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });
});
