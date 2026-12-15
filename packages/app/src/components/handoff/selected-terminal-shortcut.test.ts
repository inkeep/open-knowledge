import { expect, test } from 'vitest';
import {
  createSelectedTerminalShortcutHandoff,
  type SelectedTerminalShortcut,
} from './selected-terminal-shortcut';
import {
  type ActiveTerminalInputDetail,
  requestActiveTerminalInput,
  subscribeToActiveTerminalInput,
} from './terminal-input-events';

test('a selected shortcut still takes the event path when its host is ready', () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const target = new EventTarget();
  const received: ActiveTerminalInputDetail[] = [];
  subscribeToActiveTerminalInput((detail) => received.push(detail), target);
  handoff.subscribe('terminal', () => {
    throw new Error('a ready shortcut reached the startup receiver');
  });

  const selection = { text: 'selected passage', scratchText: 'scratch variant' };
  if (!handoff.hold(selection, ['terminal'])) {
    requestActiveTerminalInput(selection.text, { ...selection, newTab: true }, target);
  }

  expect(received).toEqual([{ ...selection, newTab: true, submit: false }]);
});

test('an eligible Agents host receives a selection while Terminal is still restoring', () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const received: string[] = [];
  handoff.subscribe('agents', ({ text }) => {
    received.push(text);
    return true;
  });

  handoff.hold({ text: 'selected passage' }, ['terminal', 'agents']);

  expect(received).toEqual(['selected passage']);
});

test('a startup selection follows a destination that changes before the other host is ready', () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const selection = { text: 'selected passage', scratchText: 'scratch variant' };
  const declined: SelectedTerminalShortcut[] = [];
  const consumed: SelectedTerminalShortcut[] = [];
  let agentsEligible = false;
  handoff.subscribe('agents', (offered) => {
    if (!agentsEligible) {
      declined.push(offered);
      return false;
    }
    consumed.push(offered);
    return true;
  });

  expect(handoff.hold(selection, ['terminal', 'agents'])).toBe(true);
  expect(declined).toEqual([selection]);

  agentsEligible = true;
  handoff.subscribe('terminal', () => false);

  expect(consumed).toEqual([selection]);
});

test('two early selections start in order even when the first agent launch is in progress', async () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const first = Promise.withResolvers<void>();
  const started: string[] = [];
  handoff.hold({ text: 'first selection' }, ['agents']);
  handoff.hold({ text: 'second selection' }, ['agents']);

  handoff.subscribe('agents', ({ text }) => {
    started.push(text);
    return text === 'first selection' ? first.promise : true;
  });

  expect(started).toEqual(['first selection']);
  first.resolve();
  await first.promise;
  expect(started).toEqual(['first selection', 'second selection']);
});

test('an explicit hide drops the waiting selection for that pane', () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const started: string[] = [];
  handoff.hold({ text: 'superseded selection' }, ['terminal']);
  handoff.cancel('terminal');
  handoff.hold({ text: 'new selection after hide' }, ['terminal']);

  handoff.subscribe('terminal', ({ text }) => {
    started.push(text);
    return true;
  });

  expect(started).toEqual(['new selection after hide']);
});

test('a selection the mounted hosts decline is gone when a host registers again', () => {
  const handoff = createSelectedTerminalShortcutHandoff();
  const terminalDeclined: string[] = [];
  const agentsDeclined: string[] = [];
  const accepted: string[] = [];
  handoff.hold({ text: 'declined selection' }, ['terminal', 'agents']);
  const stopTerminal = handoff.subscribe('terminal', ({ text }) => {
    terminalDeclined.push(text);
    return false;
  });
  handoff.subscribe('agents', ({ text }) => {
    agentsDeclined.push(text);
    return false;
  });
  expect(terminalDeclined).toContain('declined selection');
  expect(agentsDeclined).toContain('declined selection');

  stopTerminal();
  handoff.hold({ text: 'subsequent selection' }, ['terminal', 'agents']);
  handoff.subscribe('terminal', ({ text }) => {
    accepted.push(text);
    return true;
  });

  expect(accepted).toEqual(['subsequent selection']);
});
