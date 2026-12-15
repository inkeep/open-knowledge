import {
  bufferUndeliveredMenuAction as coreBufferUndeliveredMenuAction,
  MAX_BUFFERED_MENU_ACTIONS as coreCap,
  MENU_ACTION_BUFFER_POLICY as corePolicy,
  type OkMenuAction,
  type OkMenuActionDispatch,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import {
  bufferUndeliveredMenuAction,
  MAX_BUFFERED_MENU_ACTIONS,
  MENU_ACTION_BUFFER_POLICY,
} from './menu-action-buffer.ts';

test('the preload holds menu actions by the same policy the app holds them by', () => {
  expect(MENU_ACTION_BUFFER_POLICY).toEqual(corePolicy);
  expect(MAX_BUFFERED_MENU_ACTIONS).toBe(coreCap);
});

test('the preload and the app hold the same actions, in the same order, from the same presses', () => {
  const actions = Object.keys(corePolicy).filter((name): name is OkMenuAction =>
    Object.hasOwn(corePolicy, name),
  );
  const presses = [
    ...actions,
    ...actions.flatMap((action) => [action, action]),
    ...actions.flatMap((action): OkMenuAction[] => [action, 'new-doc', action]),
  ];
  const preload: OkMenuActionDispatch[] = [];
  const app: OkMenuActionDispatch[] = [];

  for (const [index, action] of presses.entries()) {
    const dispatch = { action, origin: { launcherBorne: index % 2 === 0 } };
    expect(bufferUndeliveredMenuAction(preload, dispatch)).toBe(
      coreBufferUndeliveredMenuAction(app, dispatch),
    );
    expect(preload).toEqual(app);
  }
  expect(app).toHaveLength(coreCap);
});
