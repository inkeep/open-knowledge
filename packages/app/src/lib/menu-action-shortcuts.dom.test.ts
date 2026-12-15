import { isMacOS } from '@tiptap/core';
import { afterEach, expect, test } from 'vitest';
import type { OkMenuAction } from './desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';
import { installMenuActionShortcuts } from './menu-action-shortcuts';
import { OK_MENU_ACTIONS } from './ok-menu-actions.test-helper';

const primary = () => (isMacOS() ? { metaKey: true } : { ctrlKey: true });

function pressIn(target: EventTarget, init: KeyboardEventInit): boolean {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function recordActions(): OkMenuAction[] {
  const actions: OkMenuAction[] = [];
  subscribeLocalMenuAction(OK_MENU_ACTIONS, (action) => actions.push(action));
  return actions;
}

afterEach(() => {
  __resetLocalMenuActionBusForTests();
  Reflect.deleteProperty(window, 'okDesktop');
  document.body.replaceChildren();
});

test('in Desktop the native menu owns the chord, so the page does not run it a second time', () => {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: {} });
  const actions = recordActions();
  const uninstall = installMenuActionShortcuts(window);

  expect(pressIn(document.body, { key: '>', code: 'Period', shiftKey: true, ...primary() })).toBe(
    false,
  );

  expect(actions).toEqual([]);
  uninstall();
});
