import { describe, expect, it } from 'vitest';
import {
  type CreationWatchEvent,
  failedCreationAt,
  failedCreationsIn,
  transitionWatchedCreations,
  type WatchedCreation,
} from './creation-watch-state';

const fieldNotes: Omit<WatchedCreation, 'phase'> = {
  brainId: 'op-1',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  name: 'Field notes',
  description: '',
  alias: 'field-notes',
  audience: 'team',
};

function after(...events: CreationWatchEvent[]): readonly WatchedCreation[] {
  return events.reduce(transitionWatchedCreations, [] as readonly WatchedCreation[]);
}

describe('a creation this tab started', () => {
  it('is pending once the server accepts it', () => {
    expect(after({ kind: 'accepted', creation: fieldNotes })).toEqual([
      { ...fieldNotes, phase: 'pending' },
    ]);
  });

  it('turns failed when the server says it failed', () => {
    expect(
      after({ kind: 'accepted', creation: fieldNotes }, { kind: 'failed', brainId: 'op-1' }),
    ).toEqual([{ ...fieldNotes, phase: 'failed' }]);
  });

  it('is gone once it ends any other way, and an end does not erase a failure', () => {
    expect(
      after({ kind: 'accepted', creation: fieldNotes }, { kind: 'ended', brainId: 'op-1' }),
    ).toEqual([]);
    expect(
      after(
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'failed', brainId: 'op-1' },
        { kind: 'ended', brainId: 'op-1' },
      ),
    ).toEqual([{ ...fieldNotes, phase: 'failed' }]);
  });

  it('leaves a failure only when the person dismisses it, and a dismissal does not end a pending one', () => {
    expect(
      after(
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'failed', brainId: 'op-1' },
        { kind: 'dismissed', brainId: 'op-1' },
      ),
    ).toEqual([]);
    expect(
      after({ kind: 'accepted', creation: fieldNotes }, { kind: 'dismissed', brainId: 'op-1' }),
    ).toEqual([{ ...fieldNotes, phase: 'pending' }]);
  });

  it('stays one entry when the same operation is accepted again, and fails as one', () => {
    expect(
      after(
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'failed', brainId: 'op-1' },
      ),
    ).toEqual([{ ...fieldNotes, phase: 'failed' }]);
  });

  it('replaces the failure at the same address in the same workspace when it is created again, whatever its name', () => {
    const again = { ...fieldNotes, brainId: 'op-2', name: 'field notes' };
    const elsewhere = { ...fieldNotes, brainId: 'op-3', workspaceId: 'w2' };
    const sameNameOtherAddress = { ...fieldNotes, brainId: 'op-4', alias: 'field-notes-2' };
    expect(
      after(
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'failed', brainId: 'op-1' },
        { kind: 'accepted', creation: elsewhere },
        { kind: 'accepted', creation: sameNameOtherAddress },
      ),
    ).toEqual([
      { ...fieldNotes, phase: 'failed' },
      { ...elsewhere, phase: 'pending' },
      { ...sameNameOtherAddress, phase: 'pending' },
    ]);
    expect(
      after(
        { kind: 'accepted', creation: fieldNotes },
        { kind: 'failed', brainId: 'op-1' },
        { kind: 'accepted', creation: again },
      ),
    ).toEqual([{ ...again, phase: 'pending' }]);
  });

  it('keeps the same list for an event about a creation it does not hold', () => {
    const state = after({ kind: 'accepted', creation: fieldNotes });
    for (const event of [
      { kind: 'failed', brainId: 'other' },
      { kind: 'ended', brainId: 'other' },
      { kind: 'dismissed', brainId: 'other' },
    ] as const)
      expect(transitionWatchedCreations(state, event)).toBe(state);
  });
});

describe('finding a failure', () => {
  it('finds it by workspace, and by the address it would have had', () => {
    const all = after(
      { kind: 'accepted', creation: fieldNotes },
      {
        kind: 'accepted',
        creation: { ...fieldNotes, brainId: 'op-2', name: 'Lab', alias: 'lab' },
      },
      { kind: 'failed', brainId: 'op-1' },
    );
    expect(failedCreationsIn(all, 'w1').map((creation) => creation.brainId)).toEqual(['op-1']);
    expect(failedCreationsIn(all, 'w2')).toEqual([]);
    expect(failedCreationAt(all, 'acme', 'field-notes')?.brainId).toBe('op-1');
    expect(failedCreationAt(all, 'acme', 'lab')).toBeUndefined();
  });
});
