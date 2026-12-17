import { isMacOS } from '@tiptap/core';
import { afterEach, expect, test } from 'vitest';
import type { OkMenuAction } from './desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';
import { installMenuActionShortcuts } from './menu-action-shortcuts';
import { OK_MENU_ACTIONS } from './ok-menu-actions.test-helper';
import { __resetViewMenuStateForTests, setViewMenuState } from './view-menu-state-store';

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
  __resetViewMenuStateForTests();
  __resetLocalMenuActionBusForTests();
  Reflect.deleteProperty(window, 'okDesktop');
  document.body.replaceChildren();
});

test('Cmd/Ctrl+Shift+. in the web app runs Show hidden files, from a tree row or the page', () => {
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: true });
  const actions = recordActions();
  const uninstall = installMenuActionShortcuts(window);
  const row = document.createElement('button');
  row.setAttribute('role', 'treeitem');
  document.body.append(row);

  const chord = { key: '>', code: 'Period', shiftKey: true, ...primary() };
  expect(pressIn(row, chord)).toBe(true);
  expect(pressIn(document.body, chord)).toBe(true);
  expect(pressIn(row, { key: '.', code: 'Period', ...primary() })).toBe(false);

  expect(actions).toEqual(['toggle-show-hidden-files', 'toggle-show-hidden-files']);
  uninstall();
});

test('Cmd/Ctrl+Shift+. leaves the key alone while Show hidden files cannot be changed', () => {
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: false });
  const actions = recordActions();
  const uninstall = installMenuActionShortcuts(window);
  const chord = { key: '>', code: 'Period', shiftKey: true, ...primary() };

  expect(pressIn(document.body, chord)).toBe(false);
  expect(actions).toEqual([]);

  setViewMenuState({ canChangeShowHiddenFiles: true });
  expect(pressIn(document.body, chord)).toBe(true);
  expect(actions).toEqual(['toggle-show-hidden-files']);
  uninstall();
});

test('in Desktop the native menu owns the chord, so the page does not run it a second time', ({
  onTestFinished,
}) => {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: {} });
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: true });
  const actions = recordActions();
  onTestFinished(installMenuActionShortcuts(window));

  const chord = { key: '>', code: 'Period', shiftKey: true, ...primary() };
  expect(pressIn(document.body, chord)).toBe(false);
  expect(actions).toEqual([]);
});
