import type { SatisfierId } from '@inkeep/openknowledge-core/agent-registry';
import { describe, expect, test } from 'vitest';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import {
  type ConnectionApplyEvent,
  type ConnectionApplyState,
  canWiden,
  EDITING_CONNECTION,
  type SharedRemovalChoice,
  sharedChoiceOf,
  transitionConnectionApply,
} from './agent-connection-apply-state';

const PEER = 'copilot:skill:user' as SatisfierId;
const FAILED_RESULT: ApplyAgentConnectionsResult = {
  ok: false,
  report: { actions: [], conflicts: [], withheld: [] },
  snapshot: null,
  error: 'write failed',
};
const widenable: SharedRemovalChoice = {
  peers: 'GitHub Copilot',
  tools: null,
  copies: 1,
  path: '~/.agents/skills',
  peerSatisfierIds: [PEER],
};
const stuck: SharedRemovalChoice = { ...widenable, path: null, peerSatisfierIds: [] };

const editing = EDITING_CONNECTION;
const invalid: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'invalid', message: 'Pick at least one' },
};
const notReady: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'saved-not-ready', message: 'Saved. Restart Codex.' },
};
const failed: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'failed', result: FAILED_RESULT },
};
const shared: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'shared', choice: widenable },
};
const sharedStuck: ConnectionApplyState = {
  kind: 'editing',
  notice: { kind: 'shared', choice: stuck },
};
const applying: ConnectionApplyState = { kind: 'applying', widening: [] };
const widening: ConnectionApplyState = { kind: 'applying', widening: [PEER] };

const EDITING_STATES = { editing, invalid, notReady, failed, shared, sharedStuck } as const;
const APPLYING_STATES = { applying, widening } as const;

describe('edited', () => {
  test.each([
    ['invalid', invalid],
    ['notReady', notReady],
    ['shared', shared],
    ['sharedStuck', sharedStuck],
  ] as const)('clears a %s notice that no longer describes the choices', (_n, state) => {
    expect(transitionConnectionApply(state, { kind: 'edited' })).toBe(EDITING_CONNECTION);
  });

  test('keeps the last failure, which still describes the last attempt', () => {
    expect(transitionConnectionApply(failed, { kind: 'edited' })).toBe(failed);
  });

  test.each(Object.entries({ editing, ...APPLYING_STATES }))(
    'changes nothing from %s',
    (_n, state) => {
      expect(transitionConnectionApply(state, { kind: 'edited' })).toBe(state);
    },
  );
});

describe('refused', () => {
  test.each(Object.entries(EDITING_STATES))(
    'from %s replaces the notice with the reason',
    (_n, state) => {
      expect(transitionConnectionApply(state, { kind: 'refused', message: 'No' })).toEqual({
        kind: 'editing',
        notice: { kind: 'invalid', message: 'No' },
      });
    },
  );

  test.each(Object.entries(APPLYING_STATES))('changes nothing from %s', (_n, state) => {
    expect(transitionConnectionApply(state, { kind: 'refused', message: 'No' })).toBe(state);
  });
});

describe('submitted', () => {
  test.each([
    ['editing', editing],
    ['invalid', invalid],
    ['notReady', notReady],
    ['failed', failed],
  ] as const)('from %s applies the choices alone', (_n, state) => {
    expect(transitionConnectionApply(state, { kind: 'submitted' })).toEqual(applying);
  });

  test('from a shared copy with peers applies the choices and removes the peers too', () => {
    expect(transitionConnectionApply(shared, { kind: 'submitted' })).toEqual(widening);
  });

  test('from a shared copy that cannot be changed here changes nothing', () => {
    expect(transitionConnectionApply(sharedStuck, { kind: 'submitted' })).toBe(sharedStuck);
  });

  test.each(Object.entries(APPLYING_STATES))(
    'from %s changes nothing, so a second press never sends twice',
    (_n, state) => {
      expect(transitionConnectionApply(state, { kind: 'submitted' })).toBe(state);
    },
  );
});

describe('answered', () => {
  const outcomes: readonly Extract<ConnectionApplyEvent, { kind: 'answered' }>['outcome'][] = [
    { kind: 'saved-not-ready', message: 'Saved. Restart Codex.' },
    { kind: 'failed', result: FAILED_RESULT },
    { kind: 'shared', choice: widenable },
  ];

  test.each(Object.entries(APPLYING_STATES))(
    'from %s returns to editing with the answer as the notice',
    (_n, state) => {
      expect(
        transitionConnectionApply(state, { kind: 'answered', outcome: { kind: 'applied' } }),
      ).toBe(EDITING_CONNECTION);
      for (const outcome of outcomes) {
        expect(transitionConnectionApply(state, { kind: 'answered', outcome })).toEqual({
          kind: 'editing',
          notice: outcome,
        });
      }
    },
  );

  test.each(Object.entries(EDITING_STATES))(
    'from %s changes nothing, since nothing was sent',
    (_n, state) => {
      expect(
        transitionConnectionApply(state, { kind: 'answered', outcome: { kind: 'applied' } }),
      ).toBe(state);
    },
  );
});

describe('reading the state', () => {
  test('only a shared notice offers a choice, and only a choice with peers can widen', () => {
    expect(sharedChoiceOf(shared)).toBe(widenable);
    expect(sharedChoiceOf(sharedStuck)).toBe(stuck);
    expect(sharedChoiceOf(failed)).toBeNull();
    expect(sharedChoiceOf(applying)).toBeNull();
    expect(canWiden(widenable)).toBe(true);
    expect(canWiden(stuck)).toBe(false);
    expect(canWiden(null)).toBe(false);
  });
});
