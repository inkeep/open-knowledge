import { act } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNotices } from '@/components/ui/base-toast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { SettingsWriteError } from './settings-write';
import { createSettingsWriteNotice } from './settings-write-notice';

test('a held offscreen settings failure becomes a single saved confirmation for four seconds', async ({
  onTestFinished,
}) => {
  await act(async () => {
    renderWithI18n(
      <>
        <Button>Editor</Button>
        <BaseToaster />
      </>,
    );
  });
  page.getByRole('button', { name: 'Editor' }).element().focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const reporter = createSettingsWriteNotice({ failureId: 'rename', savedId: 'renamed' });
  const place = { setting: 'Name', location: 'Brain settings', open: vi.fn() };
  const error = new SettingsWriteError('brains.update', { kind: 'unanswered' });
  act(() => reporter.failure(place, error.failure, false));
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const failure = tray.getByRole('dialog', { name: 'There was a problem' });
  expect(failure.elements()).toHaveLength(1);
  const originalCard = failure.element();
  expect(originalCard).toHaveAccessibleDescription('Name in Brain settings');
  expect(failure.getByRole('button', { name: 'Open' }).element()).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(8000));
  expect(failure.getByRole('button', { name: 'Close toast' }).element()).toBeVisible();
  act(() => reporter.settled({ error, place, confirmation: 'Name saved', controlShown: false }));
  const saved = tray.getByRole('dialog', { name: 'Name saved' });
  expect(tray.getByRole('dialog').elements()).toEqual([originalCard]);
  expect(saved.element()).toBe(originalCard);
  expect(originalCard).not.toHaveAccessibleDescription();
  expect(saved.getByRole('button', { name: 'Open' }).elements()).toHaveLength(0);
  await expectToastExpiresIn(saved, 4000);
});

async function showSettingsTray() {
  await commands.parkPointerOutsideViewport();
  await act(async () => renderWithI18n(<BaseToaster />));
}

const renamePlace = { setting: 'Name', location: 'General settings', open: () => {} };

test.for([
  { origin: 'an open field uncertainty notice is confirmed', inDialog: false },
  { origin: 'a closing dialog uncertainty notice is confirmed', inDialog: true },
])(
  'shares one published saved notice with the next save after $origin',
  async ({ inDialog }, { onTestFinished }) => {
    await showSettingsTray();
    const reporter = createSettingsWriteNotice({
      failureId: `test-settings-name-failure-${inDialog}`,
      savedId: `test-settings-name-saved-${inDialog}`,
    });
    const error = new SettingsWriteError('brains.update', { kind: 'unanswered' });
    const place = { ...renamePlace, failureInPlace: inDialog };
    const tray = page.getByRole('region', { name: 'Notifications' });
    if (inDialog) {
      window.focus();
      expect(document.hasFocus()).toBe(true);
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    act(() => {
      reporter.begin();
      if (inDialog) reporter.failureInPlace('There was a problem');
      else reporter.failure(place, error.failure, true);
    });
    expect(shownNotices()).toMatchObject([{ type: 'error', title: 'There was a problem' }]);
    if (inDialog) {
      const failure = tray.getByRole('dialog', { name: 'There was a problem' }).element();
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(failure).toHaveAttribute('data-ending-style');
      reporter.failureInPlace(null);
    }

    act(() =>
      reporter.settled({
        error,
        place,
        confirmation: 'Name set to Handbook',
        controlShown: true,
      }),
    );
    const confirmed = tray.getByRole('dialog', { name: 'Name set to Handbook' }).element();
    expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Handbook' }]);
    act(() => {
      reporter.begin();
      reporter.saved({ place, confirmation: 'Name set to Guides', controlShown: true });
    });
    expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Guides' }]);
    expect(tray.getByRole('dialog', { name: 'Name set to Guides' }).element()).toBe(confirmed);
  },
);

test('keeps one live confirmation when the reporter is recreated', async () => {
  await showSettingsTray();
  const ids = {
    failureId: 'test-settings-owner-live-failure',
    savedId: 'test-settings-owner-live-saved',
  };
  const reporter = createSettingsWriteNotice(ids);
  const error = new SettingsWriteError('brains.update', { kind: 'unanswered' });
  act(() => {
    reporter.begin();
    reporter.failure(renamePlace, error.failure, true);
  });
  expect(shownNotices()).toMatchObject([{ type: 'error', title: 'There was a problem' }]);
  act(() =>
    reporter.settled({
      error,
      place: renamePlace,
      confirmation: 'Name set to Owner handbook',
      controlShown: true,
    }),
  );
  const confirmed = page.getByRole('dialog', { name: 'Name set to Owner handbook' }).element();
  expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Owner handbook' }]);
  const recreated = createSettingsWriteNotice(ids);
  act(() => {
    recreated.begin();
    recreated.saved({
      place: renamePlace,
      confirmation: 'Name set to Owner guide',
      controlShown: true,
    });
  });
  expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Owner guide' }]);
  expect(page.getByRole('dialog', { name: 'Name set to Owner guide' }).element()).toBe(confirmed);
});

test('a fresh confirmed save retires its held refusal while another setting stays actionable', async () => {
  await showSettingsTray();
  const ids = { failureId: 'rename-held', savedId: 'rename-saved' };
  const other = createSettingsWriteNotice({ failureId: 'other-held', savedId: 'other-saved' });
  const failure = new SettingsWriteError('brains.update', { kind: 'unanswered' });
  act(() => {
    createSettingsWriteNotice(ids).failure(renamePlace, failure.failure, false);
    other.failure({ ...renamePlace, setting: 'Address' }, failure.failure, false);
  });
  expect(
    shownNotices()
      .map((notice) => notice.description)
      .sort(),
  ).toEqual(['Address in General settings', 'Name in General settings']);
  act(() =>
    createSettingsWriteNotice(ids).saved({
      place: renamePlace,
      confirmation: 'Name saved',
      controlShown: true,
    }),
  );
  expect(shownNotices()).toHaveLength(2);
  await expect.element(page.getByRole('dialog', { name: 'Name saved' })).toBeVisible();
  const held = page.getByRole('dialog', { name: 'There was a problem' });
  expect(held.element()).toHaveAccessibleDescription('Address in General settings');
  expect(held.getByRole('button', { name: 'Open' }).element()).toBeVisible();
});

test('uses a new identity after the saved notice starts closing', async ({ onTestFinished }) => {
  await showSettingsTray();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ids = {
    failureId: 'test-settings-owner-closing-failure',
    savedId: 'test-settings-owner-closing-saved',
  };
  const reporter = createSettingsWriteNotice(ids);
  act(() =>
    reporter.saved({
      place: renamePlace,
      confirmation: 'Name set to Owner journal',
      controlShown: true,
    }),
  );
  const closing = page.getByRole('dialog', { name: 'Name set to Owner journal' }).element();
  expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Owner journal' }]);
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(closing.hasAttribute('data-ending-style')).toBe(true);
  const recreated = createSettingsWriteNotice(ids);
  act(() =>
    recreated.saved({
      place: renamePlace,
      confirmation: 'Name set to Owner notes',
      controlShown: true,
    }),
  );
  expect(shownNotices()).toMatchObject([{ type: 'success', title: 'Name set to Owner notes' }]);
  expect(page.getByRole('dialog', { name: 'Name set to Owner notes' }).element()).not.toBe(closing);
});
