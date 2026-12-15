import { describe, expect, test } from 'vitest';
import type { CardActionState } from './card-action-machine';
import {
  type CardPrincipal,
  cardPrincipal,
  deriveMessageControls,
  deriveThreadCardControls,
  type ThreadCardControlsInputs,
  threadCardControlsLabel,
} from './card-controls';

const ME = 'principal-me';
const byMe = (principalId: string) => principalId === ME;

const PRINCIPALS: Record<string, CardPrincipal> = {
  author: { kind: 'known', id: ME },
  other: { kind: 'known', id: 'principal-other' },
  resolving: { kind: 'resolving' },
  retrying: { kind: 'retrying' },
  failed: { kind: 'failed' },
};

const ACTIONS: Record<string, CardActionState> = {
  idle: { kind: 'idle' },
  resolving: { kind: 'applying', action: 'resolve' },
  deletingMessage: { kind: 'applying', action: 'delete-message' },
  deletingThread: { kind: 'applying', action: 'delete-thread' },
  confirming: { kind: 'confirming', action: 'delete-thread' },
};

function inputs(overrides: Partial<ThreadCardControlsInputs> = {}): ThreadCardControlsInputs {
  return {
    principal: PRINCIPALS.author as CardPrincipal,
    selected: true,
    allowUnopenedEdit: false,
    held: false,
    action: ACTIONS.idle as CardActionState,
    replying: false,
    deletable: true,
    thread: { status: 'open', authoredBy: byMe, messageCount: 2 },
    ...overrides,
  };
}

function* everyInput(): Generator<[string, ThreadCardControlsInputs]> {
  for (const [principalName, principal] of Object.entries(PRINCIPALS))
    for (const [actionName, action] of Object.entries(ACTIONS))
      for (const selected of [true, false])
        for (const allowUnopenedEdit of [true, false])
          for (const held of [true, false])
            for (const replying of [true, false])
              for (const deletable of [true, false])
                for (const status of ['open', 'resolved'] as const)
                  for (const messageCount of [1, 2])
                    yield [
                      `${principalName}/${actionName}/selected=${selected}/allowUnopenedEdit=${allowUnopenedEdit}/held=${held}/replying=${replying}/deletable=${deletable}/${status}/${messageCount}`,
                      {
                        principal,
                        action,
                        selected,
                        allowUnopenedEdit,
                        held,
                        replying,
                        deletable,
                        thread: { status, authoredBy: byMe, messageCount },
                      },
                    ];
}

describe('thread card controls', () => {
  test.each([
    ['ready', inputs()],
    ['waiting:selection', inputs({ selected: false })],
    ['waiting:principal', inputs({ principal: { kind: 'resolving' } })],
    ['waiting:principal', inputs({ principal: { kind: 'retrying' } })],
    ['failed:principal', inputs({ principal: { kind: 'failed' } })],
    ['ready', inputs({ principal: { kind: 'known', id: 'principal-other' } })],
    ['held', inputs({ held: true, principal: { kind: 'failed' } })],
    ['waiting:action', inputs({ action: { kind: 'applying', action: 'resolve' }, held: true })],
    ['waiting:action', inputs({ replying: true })],
    ['waiting:list', inputs({ action: { kind: 'confirming', action: 'resolve' } })],
  ] as const)('the card reads %s', (label, input) => {
    expect(threadCardControlsLabel(deriveThreadCardControls(input).state)).toBe(label);
  });

  test('a failed principal read is told apart from a comment by someone else', () => {
    const failed = inputs({ principal: { kind: 'failed' } });
    const other = inputs({ principal: { kind: 'known', id: 'principal-other' } });
    expect(deriveThreadCardControls(failed).deleteThread).toEqual({
      kind: 'hidden',
      why: 'principal-failed',
    });
    expect(deriveThreadCardControls(other).deleteThread).toEqual({
      kind: 'hidden',
      why: 'not-author',
    });
    expect(deriveMessageControls(failed, byMe).edit).toEqual({
      kind: 'hidden',
      why: 'principal-failed',
    });
    expect(deriveMessageControls(other, byMe).edit).toEqual({ kind: 'hidden', why: 'not-author' });
  });

  test('the only remaining message of someone else’s thread offers no thread delete to its own author', () => {
    const replyAuthor = 'principal-reply-author';
    const reply = inputs({
      principal: { kind: 'known', id: replyAuthor },
      thread: { status: 'open', authoredBy: byMe, messageCount: 1 },
    });
    expect(deriveMessageControls(reply, (id) => id === replyAuthor)).toEqual({
      edit: { kind: 'enabled' },
      delete: { kind: 'hidden', why: 'not-author' },
    });
    const creator = inputs({ thread: { status: 'open', authoredBy: byMe, messageCount: 1 } });
    expect(deriveMessageControls(creator, byMe).delete).toEqual({ kind: 'enabled' });
  });

  test('the running action is busy and every other control waits on it', () => {
    const resolving = deriveThreadCardControls(inputs({ action: ACTIONS.resolving }));
    expect(resolving.resolve).toEqual({ kind: 'busy' });
    expect(resolving.deleteThread).toEqual({ kind: 'blocked', on: 'action' });
    expect(resolving.reply).toEqual({ kind: 'blocked', on: 'action' });
    const deleting = inputs({ action: ACTIONS.deletingMessage });
    expect(deriveMessageControls(deleting, byMe).delete).toEqual({ kind: 'busy' });
    expect(deriveMessageControls(deleting, byMe).edit).toEqual({ kind: 'blocked', on: 'action' });
    const sole = inputs({
      action: ACTIONS.deletingThread,
      thread: { status: 'open', authoredBy: byMe, messageCount: 1 },
    });
    expect(deriveMessageControls(sole, byMe).delete).toEqual({ kind: 'busy' });
  });

  test('a reply being queued keeps the other controls waiting, as one card-wide operation', () => {
    const replying = deriveThreadCardControls(inputs({ replying: true }));
    expect(replying.reply).toEqual({ kind: 'busy' });
    expect(replying.resolve).toEqual({ kind: 'blocked', on: 'action' });
  });

  test('every input class keeps the visibility and waiting rules', () => {
    let classes = 0;
    for (const [name, input] of everyInput()) {
      classes += 1;
      const controls = deriveThreadCardControls(input);
      const message = deriveMessageControls(input, byMe);
      const author = input.principal.kind === 'known' && input.principal.id === ME;
      expect(controls.resolve.kind, name).not.toBe('hidden');
      expect(controls.deleteThread.kind !== 'hidden', name).toBe(
        input.deletable && author && input.selected,
      );
      expect(message.edit.kind !== 'hidden', name).toBe(
        author && (input.selected || input.allowUnopenedEdit),
      );
      expect(controls.reply.kind !== 'hidden', name).toBe(
        input.thread.status === 'open' && input.selected,
      );
      expect(message.delete.kind !== 'hidden', name).toBe(
        input.thread.messageCount > 1 || (input.deletable && author && input.selected),
      );
      const waiting = [controls.resolve, controls.reattach, controls.retryAgent].every(
        (control) => control.kind === 'busy' || control.kind === 'blocked',
      );
      expect(waiting, name).toBe(input.action.kind !== 'idle' || input.replying);
      if (input.action.kind === 'confirming')
        expect(controls.resolve, name).toEqual({ kind: 'blocked', on: 'list' });
    }
    expect(classes).toBe(3200);
  });

  test('a missing principal id is resolving unless the read says otherwise', () => {
    expect(cardPrincipal(ME)).toEqual({ kind: 'known', id: ME });
    expect(cardPrincipal(null)).toEqual({ kind: 'resolving' });
    expect(cardPrincipal(null, 'failed')).toEqual({ kind: 'failed' });
    expect(cardPrincipal(null, 'retrying')).toEqual({ kind: 'retrying' });
    expect(cardPrincipal(null, 'known')).toEqual({ kind: 'resolving' });
  });
});
