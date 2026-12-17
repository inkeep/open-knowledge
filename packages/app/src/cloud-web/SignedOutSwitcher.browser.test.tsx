import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { expectHighlighted } from './switcher-search.test-helper';
import {
  expectSwitcherClosed,
  groupNames,
  renderSignedOutSwitcher,
  signInAction,
  switcherList,
  thisComputerPlace,
} from './this-computer-switchers.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

async function openSwitcher(name: string) {
  await userEvent.click(await screen.findByRole('button', { name }));
  return switcherList();
}

function markedCurrent(list: HTMLElement) {
  return within(list)
    .getAllByRole('menuitem')
    .filter((option) => option.dataset.current === 'true')
    .map((option) => option.textContent);
}

function glyphOf(element: HTMLElement) {
  const glyph = element.querySelector('[aria-hidden="true"]');
  if (!(glyph instanceof HTMLElement)) throw new Error('no glyph in the element');
  return glyph;
}

test('signed out, the menu lists this computer under Local only, then Sign in under Workspaces, and nothing that creates or joins a workspace', async () => {
  renderSignedOutSwitcher({});
  const list = await openSwitcher('This Mac. Switch workspace');
  await within(list).findByRole('menuitem', { name: 'Sign in' });

  expect(groupNames(list)).toEqual(['Local only', 'Workspaces']);
  expect(
    within(list)
      .getAllByRole('menuitem')
      .map((option) => option.textContent),
  ).toEqual(['This MacCurrent place', 'Sign in']);
});

test('choosing Sign in starts signing in once and closes the menu', async () => {
  const signIn = signInAction();
  renderSignedOutSwitcher({ signIn });
  const list = await openSwitcher('This Mac. Switch workspace');

  await userEvent.click(await within(list).findByRole('menuitem', { name: 'Sign in' }));

  await expectSwitcherClosed();
  expect(signIn.start).toHaveBeenCalledTimes(1);
  expect(signIn.stopWaiting).not.toHaveBeenCalled();
});

test('while sign-in waits on the browser, Workspaces says so and Cancel stops waiting', async () => {
  const signIn = signInAction({ waiting: true });
  renderSignedOutSwitcher({ signIn });
  const list = await openSwitcher('This Mac. Switch workspace');

  const cancel = await within(list).findByRole('menuitem', {
    name: 'Cancel',
    description: 'Continue in your browser to sign in',
  });
  expect(
    within(within(list).getByRole('group', { name: 'Workspaces' })).getByText(
      'Continue in your browser to sign in',
    ),
  ).toBeTruthy();
  const accessibility = await axe.run(list, {
    runOnly: ['aria-required-children', 'aria-required-parent'],
  });
  expect(accessibility.violations).toEqual([]);
  await userEvent.click(cancel);

  await expectSwitcherClosed();
  expect(signIn.stopWaiting).toHaveBeenCalledTimes(1);
  expect(signIn.start).not.toHaveBeenCalled();
});

test('while sign-in waits for the process, the item has no missing description', async () => {
  const signIn = signInAction({ waiting: true, browserWaiting: false });
  renderSignedOutSwitcher({ signIn });
  const list = await openSwitcher('This Mac. Switch workspace');
  const cancel = await within(list).findByRole('menuitem', { name: 'Cancel' });

  expect(cancel).not.toHaveAttribute('aria-describedby');
  expect(within(list).queryByText('Continue in your browser to sign in')).toBeNull();
});

test('while the window is in this computer, the button names it and its row is the current place, which choosing again leaves as it is', async () => {
  const thisComputer = thisComputerPlace({ current: true });
  renderSignedOutSwitcher({ thisComputer });
  const trigger = await screen.findByRole('button', { name: 'This Mac. Switch workspace' });
  expect(trigger.textContent).toBe('This Mac');
  const list = await openSwitcher('This Mac. Switch workspace');

  const row = await within(list).findByRole('menuitem', { name: /This Mac/ });
  expect(row).toHaveAttribute('href', '/this-device/');
  expect(markedCurrent(list)).toEqual(['This MacCurrent place']);
  await userEvent.click(row);

  await expectSwitcherClosed();
  expect(thisComputer.open).not.toHaveBeenCalled();
});

test('while the window is somewhere else, the button asks to choose and choosing this computer opens it', async () => {
  const thisComputer = thisComputerPlace({ current: false });
  renderSignedOutSwitcher({ thisComputer });
  const list = await openSwitcher('Choose a workspace');

  const row = await within(list).findByRole('menuitem', { name: 'This Mac' });
  expect(markedCurrent(list)).toEqual([]);
  await userEvent.click(row);

  await expectSwitcherClosed();
  expect(thisComputer.open).toHaveBeenCalledTimes(1);
});

test('a click with a modifier key on this computer is left to its link and opens nothing here', async () => {
  const thisComputer = thisComputerPlace({ current: false });
  renderSignedOutSwitcher({ thisComputer });
  const list = await openSwitcher('Choose a workspace');
  const row = await within(list).findByRole('menuitem', { name: 'This Mac' });
  const keepThePageHere = (event: MouseEvent) => event.preventDefault();
  window.addEventListener('click', keepThePageHere, { capture: true });
  onTestFinished(() => window.removeEventListener('click', keepThePageHere, { capture: true }));

  await userEvent.click(row, { modifiers: ['ControlOrMeta'] });

  expect(thisComputer.open).not.toHaveBeenCalled();
  expect(await switcherList()).toBe(list);
});

test.each(['expanded', 'collapsed'] as const)(
  'in the %s sidebar, this computer and Sign in are reached and chosen from the keyboard',
  async (rail) => {
    const thisComputer = thisComputerPlace({ current: false });
    const signIn = signInAction();
    renderSignedOutSwitcher({ thisComputer, signIn, collapsed: rail === 'collapsed' });
    const trigger = await screen.findByRole('button', { name: 'Choose a workspace' });

    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await expectHighlighted(await switcherList(), 'This Mac');
    await userEvent.keyboard('{Enter}');
    await expectSwitcherClosed();
    expect(thisComputer.open).toHaveBeenCalledTimes(1);

    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const list = await switcherList();
    await expectHighlighted(list, 'This Mac');
    await userEvent.keyboard('{ArrowDown}');
    await expectHighlighted(list, 'Sign in');
    await userEvent.keyboard('{Enter}');
    await expectSwitcherClosed();
    expect(signIn.start).toHaveBeenCalledTimes(1);
  },
);

describe('layout', () => {
  withAppStylesheet();

  test("right to left, this computer's glyph sits after its name and the current row's edge line is on the right", async () => {
    document.documentElement.dir = 'rtl';
    onTestFinished(() => document.documentElement.removeAttribute('dir'));
    renderSignedOutSwitcher({ thisComputer: thisComputerPlace({ current: true }) });
    const trigger = await screen.findByRole('button', { name: 'This Mac. Switch workspace' });

    expect(glyphOf(trigger).getBoundingClientRect().left).toBeGreaterThan(
      within(trigger).getByText('This Mac').getBoundingClientRect().left,
    );
    const list = await openSwitcher('This Mac. Switch workspace');
    const row = await within(list).findByRole('menuitem', { name: /This Mac/ });
    expect(glyphOf(row).getBoundingClientRect().left).toBeGreaterThan(
      within(row).getByText('This Mac').getBoundingClientRect().left,
    );
    const edge = getComputedStyle(row, '::before');
    expect({ right: edge.right, width: edge.borderRightWidth }).toEqual({
      right: '0px',
      width: '3px',
    });
  });

  test('a long name for this computer is cut short inside the button and inside its row', async () => {
    const label =
      'This computer, in a language whose name for it runs far wider than the sidebar is';
    renderSignedOutSwitcher({ thisComputer: thisComputerPlace({ current: true, label }) });
    const trigger = await screen.findByRole('button', { name: `${label}. Switch workspace` });

    const name = within(trigger).getByText(label);
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      trigger.getBoundingClientRect().right,
    );
    expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth);
    const list = await openSwitcher(`${label}. Switch workspace`);
    const row = await within(list).findByRole('menuitem', { name: new RegExp(label) });
    const rowName = within(row).getByText(label);
    expect(rowName.scrollWidth).toBeGreaterThan(rowName.clientWidth);
    expect(rowName.getBoundingClientRect().right).toBeLessThanOrEqual(
      row.getBoundingClientRect().right,
    );
  });
});
