import { describe, expect, test } from 'vitest';
import {
  actionWorkspaceId,
  isCreating,
  joiningWorkspaceId,
  openingInvitationId,
  SETUP_ACTION_IDLE,
  type SetupAction,
  type SetupActionEvent,
  type SetupActionState,
  transitionSetupAction,
} from './setup-action-state';

const ACTIONS: readonly SetupAction[] = [
  { kind: 'joining', workspaceId: 'w-acme' },
  { kind: 'declining', workspaceId: 'w-acme' },
  { kind: 'opening-file', invitationId: 'fi-1' },
  { kind: 'creating' },
];

const LEAVING_ACTIONS = ACTIONS.filter((action) => action.kind !== 'declining');
const LEFT: SetupActionEvent = { kind: 'leaving-page' };

function run(state: SetupActionState, ...events: readonly SetupActionEvent[]): SetupActionState {
  return events.reduce(transitionSetupAction, state);
}

describe('the setup page action lock', () => {
  test.each(ACTIONS)('starts $kind when nothing is in flight', (action) => {
    expect(run(SETUP_ACTION_IDLE, { kind: 'action-started', action })).toBe(action);
  });

  test.each(ACTIONS)('refuses a second action while $kind is in flight', (action) => {
    for (const second of ACTIONS)
      expect(run(action, { kind: 'action-started', action: second })).toBe(action);
  });

  test.each(ACTIONS)('frees the page once $kind is answered', (action) => {
    expect(
      run(SETUP_ACTION_IDLE, { kind: 'action-started', action }, { kind: 'action-settled' }),
    ).toEqual(SETUP_ACTION_IDLE);
  });

  test('names the workspace a join or decline is answering', () => {
    expect(ACTIONS.map(actionWorkspaceId)).toEqual(['w-acme', 'w-acme', null, null]);
    expect(actionWorkspaceId(SETUP_ACTION_IDLE)).toBeNull();
  });

  test.each(LEAVING_ACTIONS)('holds a finished $kind until the page is left', (action) => {
    const leaving = run(SETUP_ACTION_IDLE, { kind: 'action-started', action }, LEFT);
    expect(leaving).toEqual({ kind: 'leaving', after: action });
    expect(run(leaving, { kind: 'action-started', action: ACTIONS[0] })).toBe(leaving);
    expect(joiningWorkspaceId(leaving)).toBe(joiningWorkspaceId(action));
    expect(openingInvitationId(leaving)).toBe(openingInvitationId(action));
    expect(isCreating(leaving)).toBe(isCreating(action));
  });

  test.each(LEAVING_ACTIONS)('frees the page restored after a finished $kind', (action) => {
    expect(
      run(SETUP_ACTION_IDLE, { kind: 'action-started', action }, LEFT, { kind: 'page-restored' }),
    ).toEqual(SETUP_ACTION_IDLE);
  });

  test.each(ACTIONS)('keeps $kind in flight on a restored page', (action) => {
    expect(
      run(SETUP_ACTION_IDLE, { kind: 'action-started', action }, { kind: 'page-restored' }),
    ).toBe(action);
  });

  test('never leaves for a decline, which stays on the page', () => {
    const declining = ACTIONS[1];
    expect(run(declining, LEFT)).toBe(declining);
  });
});
