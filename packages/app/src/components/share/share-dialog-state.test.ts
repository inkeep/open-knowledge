import { describe, expect, test } from 'vitest';
import {
  allPeopleHeightOf,
  CLOSED_SHARE_DIALOG,
  type RemovableShareRow,
  type ShareDialogEvent,
  type ShareDialogState,
  type ShareDialogView,
  shareTabOf,
  transitionShareDialog,
} from './share-dialog-state';

const DANA: RemovableShareRow = {
  kind: 'added',
  etag: '"grant_1"',
  userId: 'usr_dana',
  name: 'Dana Kim',
  email: 'dana@example.test',
  recipient: 'member',
  role: 'viewer',
  raised: false,
  sourceUnrecognized: false,
};

function run(...events: ShareDialogEvent[]): ShareDialogState {
  return events.reduce(transitionShareDialog, CLOSED_SHARE_DIALOG);
}

function viewAfter(...events: ShareDialogEvent[]): ShareDialogView {
  const state = run(...events);
  if (state.kind !== 'open') throw new Error('Expected an open dialog');
  return state.view;
}

const opened = { kind: 'opened', documentPath: 'launch-plan', tab: 'share' } as const;
const onPublish = { ...opened, tab: 'publish' } as const;

describe('opening and closing', () => {
  test('opening on a tab shows that tab for the page', () => {
    expect(run(opened)).toEqual({
      kind: 'open',
      documentPath: 'launch-plan',
      view: { kind: 'share', removed: null },
    });
    expect(viewAfter(onPublish)).toEqual({ kind: 'publish', focus: null });
  });

  test.each<ShareDialogEvent>([
    { kind: 'dismissed' },
    { kind: 'share-access-lost' },
    { kind: 'page-left' },
  ])('$kind forgets the page from any view and keeps the view it closed from', (closing) => {
    for (const reached of [
      run(opened),
      run(opened, { kind: 'see-all-chosen', height: 480 }),
      run(opened, { kind: 'removal-started', row: DANA }),
      run(onPublish),
      run(onPublish, { kind: 'unpublish-started' }),
    ]) {
      if (reached.kind !== 'open') throw new Error('Expected an open dialog');
      expect(transitionShareDialog(reached, closing)).toEqual({
        kind: 'closed',
        lastView: reached.view,
      });
    }
  });

  test('closing a closed dialog changes nothing, and views do not change while closed', () => {
    expect(transitionShareDialog(CLOSED_SHARE_DIALOG, { kind: 'dismissed' })).toBe(
      CLOSED_SHARE_DIALOG,
    );
    const closed = run(onPublish, { kind: 'dismissed' });
    expect(transitionShareDialog(closed, { kind: 'tab-chosen', tab: 'share' })).toBe(closed);
    expect(transitionShareDialog(closed, { kind: 'unpublish-started' })).toBe(closed);
  });

  test('opening again starts from the chosen tab, not the view it closed from', () => {
    expect(run(onPublish, { kind: 'unpublish-started' }, { kind: 'dismissed' }, opened)).toEqual({
      kind: 'open',
      documentPath: 'launch-plan',
      view: { kind: 'share', removed: null },
    });
  });
});

describe('tabs', () => {
  test('switching tabs moves between Share and Publish and clears Publish focus', () => {
    const published = run(
      onPublish,
      { kind: 'unpublish-started' },
      { kind: 'unpublish-ended', unpublished: true },
    );
    expect(published).toMatchObject({ view: { kind: 'publish', focus: 'primary' } });
    const shared = transitionShareDialog(published, { kind: 'tab-chosen', tab: 'share' });
    expect(shared).toMatchObject({ view: { kind: 'share', removed: null } });
    expect(transitionShareDialog(shared, { kind: 'tab-chosen', tab: 'publish' })).toMatchObject({
      view: { kind: 'publish', focus: null },
    });
  });

  test('picking the tab already shown changes nothing', () => {
    const shared = run(opened);
    expect(transitionShareDialog(shared, { kind: 'tab-chosen', tab: 'share' })).toBe(shared);
  });

  test.each([
    ['share', viewAfter(opened), 'share'],
    ['all-people', viewAfter(opened, { kind: 'see-all-chosen', height: 1 }), 'share'],
    ['confirm-removal', viewAfter(opened, { kind: 'removal-started', row: DANA }), 'share'],
    ['publish', viewAfter(onPublish), 'publish'],
    ['confirm-unpublish', viewAfter(onPublish, { kind: 'unpublish-started' }), 'publish'],
  ] as const)('a %s view belongs to the %s tab', (_kind, view, tab) => {
    expect(shareTabOf(view)).toBe(tab);
  });
});

describe('See all', () => {
  test('See all keeps the measured height until Back, including under a removal', () => {
    const all = run(opened, { kind: 'see-all-chosen', height: 480 });
    expect(all).toMatchObject({ view: { kind: 'all-people', height: 480, removed: null } });
    if (all.kind !== 'open') throw new Error('Expected an open dialog');
    expect(allPeopleHeightOf(all.view)).toBe(480);
    expect(
      allPeopleHeightOf(
        viewAfter(
          opened,
          { kind: 'see-all-chosen', height: 480 },
          { kind: 'removal-started', row: DANA },
        ),
      ),
    ).toBe(480);
    expect(
      allPeopleHeightOf(
        viewAfter(opened, { kind: 'see-all-chosen', height: 480 }, { kind: 'back-chosen' }),
      ),
    ).toBeNull();
  });

  test('See all is only offered from Share', () => {
    const publish = run(onPublish);
    expect(transitionShareDialog(publish, { kind: 'see-all-chosen', height: 1 })).toBe(publish);
  });
});

describe('removing someone', () => {
  test('a removal returns to the list it started from, naming the row to focus', () => {
    expect(
      viewAfter(opened, { kind: 'removal-started', row: DANA }, { kind: 'removal-ended' }),
    ).toEqual({ kind: 'share', removed: DANA });
    expect(
      viewAfter(
        opened,
        { kind: 'see-all-chosen', height: 480 },
        { kind: 'removal-started', row: DANA },
        { kind: 'removal-ended' },
      ),
    ).toEqual({ kind: 'all-people', height: 480, removed: DANA });
  });

  test('a removal confirmation shows no row to focus underneath it', () => {
    expect(
      viewAfter(
        opened,
        { kind: 'removal-started', row: DANA },
        { kind: 'removal-ended' },
        { kind: 'removal-started', row: DANA },
      ),
    ).toEqual({ kind: 'confirm-removal', row: DANA, over: { kind: 'share', removed: null } });
  });

  test('a removal cannot start from Publish, and ending one that is not shown changes nothing', () => {
    const publish = run(onPublish);
    expect(transitionShareDialog(publish, { kind: 'removal-started', row: DANA })).toBe(publish);
    const shared = run(opened);
    expect(transitionShareDialog(shared, { kind: 'removal-ended' })).toBe(shared);
  });
});

describe('unpublishing', () => {
  test('a declined unpublish returns to Publish focused on Unpublish', () => {
    expect(
      viewAfter(
        onPublish,
        { kind: 'unpublish-started' },
        { kind: 'unpublish-ended', unpublished: false },
      ),
    ).toEqual({ kind: 'publish', focus: 'unpublish' });
  });

  test('unpublish is only offered from Publish', () => {
    const shared = run(opened);
    expect(transitionShareDialog(shared, { kind: 'unpublish-started' })).toBe(shared);
  });
});
