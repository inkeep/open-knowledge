import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  keepPageWhenAccountSessionEnds,
  registerBrainSessionRecovery,
  reportBrainSessionEnded,
} from '@/lib/brain-session-ended';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { hostSyncDotAccountProblems } from '@/lib/sync-dot-shown-status';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BaseToaster } from '../ui/base-toast';
import { shownNoticeCards } from '../ui/base-toast.test-helper';
import { BrainAccountRecoveryDialog } from './BrainAccountRecoveryDialog';

const savingDescription = 'Keep this tab open while your edits are saved on this device.';
const failureNotice =
  'Your edits could not be saved on this device. Keep this tab open and try again.';

afterEach(() => {
  cleanup();
  toast.clearAll();
});

function failureToast(): HTMLElement | undefined {
  return shownNoticeCards().find(
    (card) => card.querySelector('[data-slot="notice-title"]')?.textContent === failureNotice,
  );
}

function recoveryThatFailsOnce() {
  const firstSave = Promise.withResolvers<void>();
  const retrySave = Promise.withResolvers<void>();
  const attempts = [firstSave, retrySave].values();
  onTestFinished(() => {
    firstSave.resolve();
    retrySave.resolve();
  });
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        const attempt = attempts.next();
        if (attempt.done) throw new Error('Unexpected recovery save');
        return attempt.value.promise;
      },
      resume: () => {},
    }),
  );
  return { firstSave, retrySave };
}

test('a failed recovery save on a page with no sync dot keeps a dialog with Try again that cannot be closed, and no notice, until the user retries', async () => {
  const { firstSave, retrySave } = recoveryThatFailsOnce();
  keepPageWhenAccountSessionEnds(async () => 'ended');
  renderWithI18n(
    <>
      <BaseToaster />
      <BrainAccountRecoveryDialog />
    </>,
  );

  const control = toast.show({ title: failureNotice, tone: 'error' });
  await waitFor(() => expect(failureToast()).toBeDefined());
  act(() => toast.clear(control));
  await waitFor(() => expect(failureToast()).toBeUndefined());
  act(() => reportBrainSessionEnded('/fixture/recovery'));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });
  await act(async () => firstSave.reject(new Error('Fixture save failed')));

  const failed = await screen.findByRole('dialog', {
    name: "Couldn't save your edits",
    description: failureNotice,
  });
  expect(within(failed).queryByRole('button', { name: /close/i })).toBeNull();
  expect(failureToast()).toBeUndefined();
  await userEvent.keyboard('{Escape}');
  expect(screen.getByRole('dialog', { name: "Couldn't save your edits" })).toBeDefined();

  await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });

  await act(async () => retrySave.resolve());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a failed recovery save where a sync dot shows account problems reports the failure in its own notice, not the dialog, until the user retries', async () => {
  const { firstSave, retrySave } = recoveryThatFailsOnce();
  onTestFinished(hostSyncDotAccountProblems());
  keepPageWhenAccountSessionEnds(async () => 'ended');
  renderWithI18n(
    <>
      <BaseToaster />
      <BrainAccountRecoveryDialog />
    </>,
  );

  act(() => reportBrainSessionEnded('/fixture/recovery'));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });
  await act(async () => firstSave.reject(new Error('Fixture save failed')));
  await waitFor(() => expect(failureToast()).toBeDefined());
  expect(screen.queryByRole('dialog', { name: "Couldn't save your edits" })).toBeNull();

  const notice = failureToast();
  if (notice === undefined) throw new Error('expected the failed-save notice');
  await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });

  await act(async () => retrySave.resolve());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a deleted account reloads onto its screen only after a recovery save succeeds', async () => {
  const firstSave = Promise.withResolvers<void>();
  const retrySave = Promise.withResolvers<void>();
  const attempts = [firstSave, retrySave].values();
  onTestFinished(() => {
    firstSave.resolve();
    retrySave.resolve();
  });
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        const attempt = attempts.next();
        if (attempt.done) throw new Error('Unexpected recovery save');
        return attempt.value.promise;
      },
      resume: () => {},
    }),
  );
  keepPageWhenAccountSessionEnds(async () => 'deactivated');
  const navigations = catchPageNavigations();
  renderWithI18n(
    <>
      <BaseToaster />
      <BrainAccountRecoveryDialog />
    </>,
  );

  act(() => reportBrainSessionEnded('/fixture/recovery'));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });
  await act(async () => firstSave.reject(new Error('Fixture save failed')));
  const failed = await screen.findByRole('dialog', { name: "Couldn't save your edits" });

  await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('dialog', { name: 'Saving your edits', description: savingDescription });
  expect(navigations).toEqual([]);

  await act(async () => retrySave.resolve());
  await waitFor(() =>
    expect(navigations).toEqual([expect.objectContaining({ navigationType: 'reload' })]),
  );
});
