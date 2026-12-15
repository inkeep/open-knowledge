import { describe, expect, test } from 'vitest';
import {
  type ConnectionDialogState,
  configuringAgent,
  NO_CONNECTION_DIALOG,
  transitionConnectionDialog,
} from './agent-connection-dialog-state';

const configuring: ConnectionDialogState = { kind: 'configuring', agentId: 'claude' };

describe('agent connection setup', () => {
  test('choosing a tool opens setup for that tool', () => {
    const next = transitionConnectionDialog(NO_CONNECTION_DIALOG, {
      kind: 'configure-chosen',
      agentId: 'claude',
    });
    expect(configuringAgent(next)).toBe('claude');
  });

  test('another tool cannot replace setup while it is open', () => {
    expect(
      transitionConnectionDialog(configuring, { kind: 'configure-chosen', agentId: 'cursor' }),
    ).toBe(configuring);
  });

  test.each(['saved', 'dismissed'] as const)(
    '%s closes setup and leaves closed setup closed',
    (kind) => {
      expect(transitionConnectionDialog(configuring, { kind })).toBe(NO_CONNECTION_DIALOG);
      expect(transitionConnectionDialog(NO_CONNECTION_DIALOG, { kind })).toBe(NO_CONNECTION_DIALOG);
    },
  );
});
