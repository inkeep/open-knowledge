import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, test } from 'vitest';
import { createAppWindowRegistry } from '../app-windows/registry.ts';
import { cloudBrainRef } from '../landing/references.test-helper.ts';
import { shellWindowDispatch } from './shell-window-dispatch.ts';
import { createShellWindowStates } from './window-states.ts';

function rig(kind: 'main' | 'note' | 'terminal' | 'lone-file' = 'main') {
  const writer = createAppWindowRegistry();
  writer.add(
    {
      id: 1,
      webContents: {
        id: 101,
        isDestroyed: () => false,
        getURL: () => 'ok-app://localhost/',
        send: () => {},
      },
      isDestroyed: () => false,
    },
    kind,
    null,
  );
  const states = createShellWindowStates();
  const frame = { frameTreeNodeId: 7, url: 'ok-app://localhost/' };
  const event = {
    sender: { id: 101, mainFrame: frame },
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  const dispatch = shellWindowDispatch({
    registry: writer.registry,
    states,
    endpoint: { current: () => ({ state: 'none-yet' }) },
  });
  return { dispatch, event, states };
}

const endpointRequest = { kind: 'local-endpoint' } as const;

describe('a registered app window local endpoint request', () => {
  test.each(['main', 'note', 'terminal', 'lone-file'] as const)(
    'returns the endpoint state to the registered %s window own page',
    (kind) => {
      const r = rig(kind);
      expect(r.dispatch(r.event, endpointRequest)).toEqual({
        kind: 'local-endpoint',
        result: { state: 'none-yet' },
      });
      expect(r.states.windows()).toEqual([]);
    },
  );

  test('refuses an unknown owner, child frame and foreign app origin before returning the endpoint', () => {
    const r = rig();
    for (const event of [
      { ...r.event, sender: { ...r.event.sender, id: 999 } },
      { ...r.event, senderFrame: { ...r.event.senderFrame, frameTreeNodeId: 8 } },
      { ...r.event, senderFrame: { ...r.event.senderFrame, url: 'https://foreign.example/' } },
    ])
      expect(() => r.dispatch(event, endpointRequest)).toThrow(/registered window/);
  });

  test('refuses a renderer request to establish main-process Cloud credentials', () => {
    const r = rig();
    expect(() =>
      r.dispatch(r.event, { kind: 'connect-cloud-brain', brain: cloudBrainRef(1) }),
    ).toThrow();
  });
});
