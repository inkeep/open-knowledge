import type {
  CloudFolderReviewBrief,
  CloudFolderReviewResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  BRAIN_URL,
  COUNTS,
  installBridge,
  NEXT_REVISION,
  op,
  openDetails,
  page,
  REVISION,
  renderDialog,
  safety,
  statusResult,
  summary,
  uninstallBridge,
} from './CloudFolderReviewDialog.test-helper';

const THIRD_REVISION = 'c'.repeat(64);

function liveReview(revision: string): CloudFolderReviewBrief {
  return {
    reviewId: 'review-1',
    revision,
    sequence: 1,
    counts: null,
    stale: false,
    zeroChange: revision === THIRD_REVISION,
  };
}

function button(testId: string): HTMLButtonElement {
  const found = screen.getByTestId(testId);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`${testId} is not a button`);
  return found;
}

afterEach(() => {
  uninstallBridge();
});

const NO_CLASS_CHANGES = { additions: 0, edits: 0, renames: 0, deletions: 0 };

function reviewWithClasses(byClass: typeof NO_CLASS_CHANGES, relatedEdits = 0) {
  return statusResult({ review: summary({ counts: { ...COUNTS, byClass, relatedEdits } }) });
}

describe('the short view a review opens with', () => {
  test('it opens with focus on its title rather than the close button', async () => {
    installBridge({});
    renderDialog();
    const title = await screen.findByRole('heading', { name: 'Review folder changes' });
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(title));
  });

  test.each([
    [
      'many deletes or edits',
      { cause: 'bulk-change' },
      'Sync paused because many files in this folder were deleted or edited at once. Nothing syncs in either direction until you decide.',
    ],
    [
      'staged conflict choices',
      { cause: 'staged-choices' },
      'Sync paused to apply the conflict choices you made. Nothing syncs in either direction until you decide.',
    ],
    [
      'a folder that became a link',
      { cause: 'link-held', path: 'notes/linked' },
      'Sync paused because notes/linked became a link. Nothing syncs in either direction until you decide.',
    ],
    [
      'a link the cloud folder blocks',
      { cause: 'link-cloud-not-empty', path: 'notes/linked' },
      'Sync paused because notes/linked became a link. Nothing syncs in either direction until you decide.',
    ],
    [
      'no recorded cause',
      {},
      'Nothing syncs in either direction until you decide what to do with these changes.',
    ],
  ])('it says why sync paused for %s', async (_case, detail, description) => {
    installBridge({});
    renderDialog(safety({ holds: [{ kind: 'bulk-review-required', since: 1, detail }] }));
    expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(description);
  });

  test.each([
    [
      'deletions and other changes',
      { additions: 3, edits: 0, renames: 1, deletions: 9 },
      0,
      '9 deleted · 3 added · 1 renamed',
      'Applying deletes 9 files from the cloud.',
    ],
    [
      'one deletion',
      { additions: 0, edits: 4, renames: 0, deletions: 1 },
      0,
      '1 deleted · 4 edited',
      'Applying deletes 1 file from the cloud.',
    ],
    ['edits only', { ...NO_CLASS_CHANGES, edits: 2 }, 0, '2 edited', null],
    [
      'edits beside the link updates a rename makes',
      { additions: 0, edits: 5, renames: 1, deletions: 1 },
      2,
      '1 deleted · 3 edited · 1 renamed',
      'Applying deletes 1 file from the cloud.',
    ],
  ])(
    'with %s it sums up only the kinds present, deletions first, and says what applying deletes',
    async (_case, byClass, relatedEdits, line, deletes) => {
      installBridge({ status: () => reviewWithClasses(byClass, relatedEdits) });
      renderDialog();
      expect((await screen.findByTestId('cloud-folder-review-summary')).textContent).toBe(line);
      const warning = screen.queryByTestId('cloud-folder-review-deletes-cloud');
      expect(warning?.textContent ?? null).toBe(deletes);
    },
  );

  test('its reason and summary follow a language switch made while it is open', async () => {
    installBridge({
      status: () => reviewWithClasses({ additions: 0, edits: 4, renames: 0, deletions: 1 }),
    });
    renderDialog(
      safety({
        holds: [{ kind: 'bulk-review-required', since: 1, detail: { cause: 'bulk-change' } }],
      }),
    );
    expect((await screen.findByTestId('cloud-folder-review-summary')).textContent).toBe(
      '1 deleted · 4 edited',
    );
    onTestFinished(() => act(() => dynamicActivate('en')));

    await act(() => dynamicActivate('fr'));

    expect(screen.getByTestId('cloud-folder-review-summary').textContent).toBe(
      '1 supprimé · 4 modifiés',
    );
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      'La synchronisation est en pause, car de nombreux fichiers de ce dossier ont été supprimés ou modifiés en même temps. Rien n’est synchronisé dans un sens ou dans l’autre tant que vous n’avez pas décidé.',
    );
  });

  test('the list, search and paging stay hidden until Show details, which Hide details reverses', async () => {
    const bridge = installBridge({});
    const user = userEvent.setup();
    renderDialog();
    const toggle = await screen.findByTestId('cloud-folder-review-details-toggle');
    await waitFor(() => expect(bridge.folderReviewPage).toHaveBeenCalledTimes(1));
    await bridge.folderReviewPage.mock.results[0]?.value;
    expect(toggle).toHaveAccessibleName('Show details');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('cloud-folder-review-list')).toBeNull();
    expect(screen.queryByLabelText('Search changes')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-review-range')).toBeNull();

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle).toHaveAccessibleName('Hide details');
    expect(document.activeElement).toBe(toggle);
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(region?.contains(screen.getByTestId('cloud-folder-review-list'))).toBe(true);
    expect(region?.contains(screen.getByLabelText('Search changes'))).toBe(true);
    expect(screen.getAllByTestId('cloud-folder-review-entry')).toHaveLength(1);

    await user.click(toggle);
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-list')).toBeNull());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle).toHaveAccessibleName('Show details');
    expect(document.activeElement).toBe(toggle);
  });

  test('link updates elsewhere, staged conflict choices and changes on this device only stay in view with the details closed', async () => {
    installBridge({});
    renderDialog();
    expect((await screen.findByTestId('cloud-folder-review-related')).textContent).toBe(
      '2 link updates in other cloud documents · 1 outside this folder',
    );
    expect(screen.getByTestId('cloud-folder-review-staged').textContent).toBe(
      '1 conflict choice staged',
    );
    expect(screen.getByTestId('cloud-folder-review-local').textContent).toBe(
      '1 change on this device only',
    );
    expect(
      screen.getByTestId('cloud-folder-review-details-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
  });

  test('a review of staged conflict choices alone shows them without an empty summary', async () => {
    installBridge({
      status: () =>
        statusResult({
          review: summary({
            counts: {
              ...COUNTS,
              byClass: NO_CLASS_CHANGES,
              byLane: { document: NO_CLASS_CHANGES, asset: NO_CLASS_CHANGES },
              relatedEdits: 0,
              outsideBinding: 0,
              stagedChoices: 2,
              localEffects: { restores: 0, replacements: 0, renames: 0, deletions: 0 },
            },
          }),
        }),
    });
    renderDialog();
    expect((await screen.findByTestId('cloud-folder-review-staged')).textContent).toBe(
      '2 conflict choices staged',
    );
    expect(screen.queryByTestId('cloud-folder-review-summary')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-review-deletes-cloud')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-review-local')).toBeNull();
  });

  test('the header stops saying sync is paused once the pause clears after Apply', async () => {
    installBridge({});
    const user = userEvent.setup();
    const { show } = renderDialog(
      safety({
        holds: [{ kind: 'bulk-review-required', since: 1, detail: { cause: 'bulk-change' } }],
      }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(
      'Sync paused because many files in this folder were deleted or edited at once. Nothing syncs in either direction until you decide.',
    );
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    await screen.findByTestId('cloud-folder-review-applied');
    show(safety({ holds: [] }));
    await waitFor(() => expect(dialog).not.toHaveAccessibleDescription());
    expect(dialog.textContent).not.toContain('Nothing syncs');
    expect(screen.getByTestId('cloud-folder-review-applied')).toBeTruthy();
  });

  test('an interrupted apply still says nothing syncs until you decide', async () => {
    installBridge({});
    renderDialog(safety({ holds: [{ kind: 'batch-interrupted', since: 1, detail: {} }] }));
    expect(await screen.findByRole('dialog')).toHaveAccessibleDescription(
      'Nothing syncs in either direction until you decide what to do with these changes.',
    );
  });

  test('the apply button is named Apply changes', async () => {
    installBridge({});
    renderDialog();
    expect(await screen.findByTestId('cloud-folder-review-apply')).toHaveAccessibleName(
      'Apply changes',
    );
  });
});

describe('reviewing bulk folder changes in a real browser', () => {
  test('a stale review stays inspectable but cannot be applied, and it rebuilds itself without a Refresh button', async () => {
    let refreshed = false;
    let finish: () => void = () => {};
    const bridge = installBridge({
      status: () =>
        refreshed
          ? statusResult({ review: summary({ revision: NEXT_REVISION }) })
          : statusResult({
              review: summary({ stale: true }),
              freshness: {
                checked: true,
                stale: true,
                reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
              },
            }),
      pages: () =>
        page([op('op-1', 'create', 'notes/a.md')], 0, 1, refreshed ? NEXT_REVISION : REVISION),
      refresh: () =>
        new Promise<CloudFolderReviewResult>((resolve) => {
          finish = () => {
            refreshed = true;
            resolve({ ok: true, status: safety(), review: summary({ revision: NEXT_REVISION }) });
          };
        }),
    });
    renderDialog();
    await openDetails(userEvent.setup());
    expect(await screen.findAllByTestId('cloud-folder-review-entry')).toHaveLength(1);
    const stale = await screen.findByTestId('cloud-folder-review-stale');
    expect(stale.textContent).toContain('This review is out of date');
    expect(stale.textContent).toContain('notes/a.md changed on this device.');
    expect(stale.textContent).toContain('until it updates with the current changes');
    expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId('cloud-folder-review-reject') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByTestId('cloud-folder-review-refresh')).toBeNull();
    expect(screen.queryByRole('button', { name: /refresh/i })).toBeNull();
    expect((await screen.findByTestId('cloud-folder-review-refreshing')).textContent).toContain(
      'Updating this review',
    );
    await waitFor(() => expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(1));

    finish();
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-stale')).toBeNull());
    await userEvent.click(await screen.findByRole('button', { name: 'Got it' }));
    await waitFor(() =>
      expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(1);
  });

  test('an automatic rebuild during local activity waits visibly, explains why and does not retry until activity changes', async () => {
    const rebuild = Promise.withResolvers<CloudFolderReviewResult>();
    const bridge = installBridge({
      status: () =>
        statusResult({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
          },
        }),
      refresh: () => rebuild.promise,
    });
    renderDialog();
    expect((await screen.findByTestId('cloud-folder-review-refreshing')).textContent).toContain(
      'Updating this review',
    );
    expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
      true,
    );
    rebuild.resolve({
      ok: false,
      reason: 'settling',
      message: 'still changing',
      status: safety(),
      review: summary(),
      staleReasons: [],
      missingVariants: [],
    });
    expect((await screen.findByTestId('cloud-folder-review-notice')).textContent).toContain(
      'Local changes are still being made. This review updates once they stop.',
    );
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-refreshing')).toBeNull());
    expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(1);
    expect(bridge.folderReviewStatus).toHaveBeenCalledTimes(1);
  });

  test('a review that stays stale for the cloud after rebuilding stops after two tries, offers Check again, and can still be rejected once its update is acknowledged', async () => {
    let rebuilds = 0;
    const listed = Promise.withResolvers<void>();
    const revision = () => 'abcd'.charAt(rebuilds).repeat(64);
    const review = () => summary({ stale: true, revision: revision() });
    const bridge = installBridge({
      status: () =>
        statusResult({
          review: review(),
          freshness: {
            checked: true,
            stale: true,
            reasons: [{ code: 'cloud-unobserved', subject: 'notes/a.md' }],
          },
        }),
      pages: () => page([op('op-1', 'create', 'notes/a.md')], 0, 1, revision()),
      refresh: async () => {
        await listed.promise;
        rebuilds += 1;
        return { ok: true, status: safety(), review: review() };
      },
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    expect(await screen.findAllByTestId('cloud-folder-review-entry')).toHaveLength(1);
    listed.resolve();
    const again = await screen.findByTestId('cloud-folder-review-check-again');
    expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(2);
    expect(button('cloud-folder-review-apply').disabled).toBe(true);
    expect(button('cloud-folder-review-reject').disabled).toBe(true);
    await user.click(await screen.findByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(button('cloud-folder-review-reject').disabled).toBe(false));
    expect(button('cloud-folder-review-apply').disabled).toBe(true);
    await user.click(again);
    await waitFor(() => expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(3));
    expect(await screen.findByTestId('cloud-folder-review-check-again')).toBeTruthy();
    expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(3);
  });

  test('a change opens its details beside the list only after it is chosen, and the details close again', async () => {
    installBridge({
      pages: () =>
        page([op('op-1', 'create', 'notes/a.md'), op('op-2', 'delete', 'notes/b.md')], 0, 2),
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    const rows = await screen.findAllByTestId('cloud-folder-review-entry');
    expect(screen.queryByTestId('cloud-folder-review-item')).toBeNull();
    expect(screen.queryByText(/select a change/i)).toBeNull();
    expect(rows[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(rows[0]?.hasAttribute('aria-controls')).toBe(false);

    const first = rows[0];
    if (first === undefined) throw new Error('no first row');
    await user.click(first);
    const details = await screen.findByTestId('cloud-folder-review-item');
    expect(details.getAttribute('data-item-key')).toBe('op-1');
    expect(first.getAttribute('aria-pressed')).toBe('true');
    expect(first.getAttribute('aria-controls')).toBe(details.parentElement?.id);

    await user.click(screen.getByRole('button', { name: 'Close details' }));
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-item')).toBeNull());
    expect(first.getAttribute('aria-pressed')).toBe('false');

    await user.click(first);
    await screen.findByTestId('cloud-folder-review-item');
    await user.click(first);
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-item')).toBeNull());
  });

  test('Reject asks first, then puts the folder back for exactly this review and offers Done', async () => {
    let rejected = false;
    const bridge = installBridge({
      status: () => (rejected ? statusResult({ review: null, freshness: null }) : statusResult()),
      reject: async () => {
        rejected = true;
        return { ok: true, status: safety({ holds: [] }), review: null };
      },
    });
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog();
    const reject = await screen.findByTestId('cloud-folder-review-reject');
    await waitFor(() => expect((reject as HTMLButtonElement).disabled).toBe(false));
    await user.click(reject);

    const confirm = await screen.findByRole('alertdialog');
    expect(confirm.textContent).toContain('Reject these changes?');
    expect(confirm.textContent).toContain('the way the cloud has it');
    expect(confirm.textContent).toContain('sync trash');
    expect(bridge.folderReviewReject).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Reject changes' }));

    await waitFor(() =>
      expect(bridge.folderReviewReject).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: REVISION,
      }),
    );
    const rejectedNote = await screen.findByTestId('cloud-folder-review-rejected');
    expect(rejectedNote.textContent).toContain('put back the way the cloud has it');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByTestId('cloud-folder-review-done')).toBeTruthy();
    expect(screen.queryByTestId('cloud-folder-review-reject')).toBeNull();
    expect(document.activeElement).toBe(rejectedNote);
    expect(bridge.folderReviewApprove).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cloud-folder-review-none')).toBeNull();
    await user.click(await screen.findByTestId('cloud-folder-review-done'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('cancelling the Reject confirmation changes nothing', async () => {
    const bridge = installBridge({});
    const user = userEvent.setup();
    renderDialog();
    const reject = await screen.findByTestId('cloud-folder-review-reject');
    await waitFor(() => expect((reject as HTMLButtonElement).disabled).toBe(false));
    await user.click(reject);
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bridge.folderReviewReject).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(reject));
    expect(screen.getByTestId('cloud-folder-review-dialog')).toBeTruthy();
  });

  test('a Reject that stops partway shows the cause, the file and the remedy from folder sync, and keeps saying so across the rebuild until dismissed', async () => {
    const stoppedMessage =
      'Putting the folder back stopped because notes/a.md changed after the review was shown. notes/a.md was left as it is, and any files put back earlier stay that way. Review the changes again.';
    let calls = 0;
    let rebuilt = false;
    let finish: () => void = () => {};
    const bridge = installBridge({
      status: () =>
        rebuilt
          ? statusResult({ review: summary({ revision: NEXT_REVISION }) })
          : calls === 0
            ? statusResult()
            : statusResult({
                review: summary({ stale: true }),
                freshness: {
                  checked: true,
                  stale: true,
                  reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
                },
              }),
      pages: () =>
        page([op('op-1', 'create', 'notes/a.md')], 0, 1, rebuilt ? NEXT_REVISION : REVISION),
      refresh: () =>
        new Promise<CloudFolderReviewResult>((resolve) => {
          finish = () => {
            rebuilt = true;
            resolve({ ok: true, status: safety(), review: summary({ revision: NEXT_REVISION }) });
          };
        }),
      reject: async () => {
        calls += 1;
        return {
          ok: false,
          reason: 'interrupted',
          message: stoppedMessage,
          status: safety(),
          review: summary({ stale: true }),
          staleReasons: [],
          missingVariants: [],
        };
      },
    });
    const user = userEvent.setup();
    renderDialog();
    const reject = await screen.findByTestId('cloud-folder-review-reject');
    await waitFor(() => expect((reject as HTMLButtonElement).disabled).toBe(false));
    await user.click(reject);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Reject changes',
      }),
    );
    const stoppedAlert = await screen.findByTestId('cloud-folder-review-reject-stopped');
    expect(stoppedAlert.textContent).toContain(stoppedMessage);
    await waitFor(() => expect(document.activeElement).toBe(stoppedAlert));
    expect((await screen.findByTestId('cloud-folder-review-stale')).textContent).toContain(
      'notes/a.md changed on this device.',
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByTestId('cloud-folder-review-rejected')).toBeNull();
    await waitFor(() => expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(1));
    finish();
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-stale')).toBeNull());
    await user.click(await screen.findByRole('button', { name: 'Got it' }));
    await waitFor(() =>
      expect((screen.getByTestId('cloud-folder-review-reject') as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    const stopped = screen.getByTestId('cloud-folder-review-reject-stopped');
    expect(stopped.textContent).toContain(stoppedMessage);
    await user.click(within(stopped).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('cloud-folder-review-reject-stopped')).toBeNull();
  });

  test.each([
    {
      stop: 'a file still being published',
      failureCode: undefined,
      message:
        'Nothing was put back because notes/a.md is still being published. Try again shortly.',
    },
    {
      stop: 'another pause',
      failureCode: 'held' as const,
      message:
        'Nothing was put back because folder sync paused for another reason before notes/a.md was put back. Resolve that pause, then review the changes again.',
    },
  ])(
    'a Reject that stops on $stop before moving anything shows the cause, the file and the remedy from folder sync',
    async ({ failureCode, message }) => {
      installBridge({
        reject: async () => ({
          ok: false,
          reason: 'failed',
          ...(failureCode === undefined ? {} : { failureCode }),
          message,
          status: safety(),
          review: summary(),
          staleReasons: [],
          missingVariants: [],
        }),
      });
      const user = userEvent.setup();
      renderDialog();
      const reject = await screen.findByTestId('cloud-folder-review-reject');
      await waitFor(() => expect((reject as HTMLButtonElement).disabled).toBe(false));
      await user.click(reject);
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Reject changes',
        }),
      );
      const notice = await screen.findByTestId('cloud-folder-review-notice');
      expect(notice.textContent).toBe(message);
      expect(screen.queryByTestId('cloud-folder-review-rejected')).toBeNull();
    },
  );

  test('after a Reject, a newer review that is out of date in the same dialog still rebuilds itself and no longer says the folder was put back', async () => {
    let phase: 'held' | 'rejected' | 'newer' = 'held';
    const bridge = installBridge({
      status: () =>
        phase === 'held'
          ? statusResult()
          : phase === 'rejected'
            ? statusResult({ review: null, freshness: null })
            : statusResult({
                review: summary({ revision: NEXT_REVISION, stale: true }),
                freshness: {
                  checked: true,
                  stale: true,
                  reasons: [{ code: 'local-changed', subject: 'notes/b.md' }],
                },
              }),
      pages: () =>
        page(
          [op('op-1', 'create', phase === 'newer' ? 'notes/b.md' : 'notes/a.md')],
          0,
          1,
          phase === 'newer' ? NEXT_REVISION : REVISION,
        ),
      reject: async () => {
        phase = 'rejected';
        return { ok: true, status: safety({ holds: [] }), review: null };
      },
    });
    const user = userEvent.setup();
    const { show } = renderDialog(safety({ review: liveReview(REVISION) }));
    await waitFor(() => expect(button('cloud-folder-review-reject').disabled).toBe(false));
    await user.click(button('cloud-folder-review-reject'));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Reject changes',
      }),
    );
    await screen.findByTestId('cloud-folder-review-rejected');
    expect(bridge.folderReviewRefresh).not.toHaveBeenCalled();

    phase = 'newer';
    show(safety({ review: liveReview(NEXT_REVISION) }));
    expect((await screen.findByTestId('cloud-folder-review-stale')).textContent).toContain(
      'notes/b.md changed on this device.',
    );
    await waitFor(() => expect(bridge.folderReviewRefresh).toHaveBeenCalled());
    expect(screen.queryByTestId('cloud-folder-review-rejected')).toBeNull();
  });

  test('a review that updates while it is open asks for another look before Apply, Reject or Resume work again', async () => {
    let revision = REVISION;
    const bridge = installBridge({
      status: () =>
        statusResult({ review: summary({ revision, zeroChange: revision === THIRD_REVISION }) }),
      pages: () =>
        revision === THIRD_REVISION
          ? page([], 0, 0, revision)
          : page(
              [op('op-1', 'create', revision === REVISION ? 'notes/first.md' : 'notes/second.md')],
              0,
              1,
              revision,
            ),
    });
    const user = userEvent.setup();
    const { show } = renderDialog(safety({ review: liveReview(REVISION) }));
    await openDetails(user);

    await screen.findByText('notes/first.md');
    await waitFor(() => expect(button('cloud-folder-review-apply').disabled).toBe(false));
    expect(screen.queryByTestId('cloud-folder-review-revised')).toBeNull();
    await user.click(button('cloud-folder-review-reject'));
    await screen.findByRole('alertdialog');

    revision = NEXT_REVISION;
    show(safety({ review: liveReview(NEXT_REVISION) }));
    const revised = await screen.findByTestId('cloud-folder-review-revised');
    expect(revised.textContent).toContain(
      'This review updated. Look over the changes again before you continue.',
    );
    await screen.findByText('notes/second.md');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(button('cloud-folder-review-apply').disabled).toBe(true);
    expect(button('cloud-folder-review-reject').disabled).toBe(true);

    await user.click(within(revised).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-revised')).toBeNull());
    expect(button('cloud-folder-review-apply').disabled).toBe(false);
    expect(button('cloud-folder-review-reject').disabled).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();

    revision = THIRD_REVISION;
    show(safety({ review: liveReview(THIRD_REVISION) }));
    await screen.findByTestId('cloud-folder-review-zero');
    const revisedAgain = await screen.findByTestId('cloud-folder-review-revised');
    expect(button('cloud-folder-review-resume').disabled).toBe(true);

    await user.click(within(revisedAgain).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(button('cloud-folder-review-resume').disabled).toBe(false));
    await user.click(button('cloud-folder-review-resume'));
    await waitFor(() =>
      expect(bridge.folderReviewResume).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: THIRD_REVISION,
      }),
    );
    expect(bridge.folderReviewApprove).not.toHaveBeenCalled();
    expect(bridge.folderReviewReject).not.toHaveBeenCalled();
  });
  test('a list whose first page fails to load says so and loads it again on Try again', async () => {
    let failFirst = true;
    const bridge = installBridge({
      pages: () => {
        if (failFirst) {
          failFirst = false;
          return {
            ok: false,
            reason: 'busy',
            message: 'The folder host is busy.',
            status: null,
            review: null,
            staleReasons: [],
            missingVariants: [],
          };
        }
        return page([op('op-1', 'create', 'notes/a.md')], 0, 1);
      },
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);

    const failure = await screen.findByTestId('cloud-folder-review-page-error');
    expect(failure.getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('cloud-folder-review-empty')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-review-range')).toBeNull();
    await user.click(within(failure).getByRole('button', { name: 'Try again' }));
    expect(document.activeElement).toBe(screen.getByTestId('cloud-folder-review-search'));

    expect(await screen.findAllByTestId('cloud-folder-review-entry')).toHaveLength(1);
    expect(screen.queryByTestId('cloud-folder-review-page-error')).toBeNull();
    expect(bridge.folderReviewPage).toHaveBeenCalledTimes(2);
    expect(bridge.folderReviewPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: REVISION, cursor: null }),
    );
  });

  test('a review that goes out of date while Reject is being confirmed closes the confirmation as it rebuilds', async () => {
    let stale = false;
    const rebuild = Promise.withResolvers<CloudFolderReviewResult>();
    const bridge = installBridge({
      status: () =>
        stale
          ? statusResult({
              review: summary({ stale: true }),
              freshness: {
                checked: true,
                stale: true,
                reasons: [{ code: 'local-changed', subject: 'notes/a.md' }],
              },
            })
          : statusResult(),
      refresh: () => rebuild.promise,
    });
    const user = userEvent.setup();
    const { show } = renderDialog(safety({ review: liveReview(REVISION) }));
    await waitFor(() => expect(button('cloud-folder-review-reject').disabled).toBe(false));
    await user.click(button('cloud-folder-review-reject'));
    await screen.findByRole('alertdialog');

    stale = true;
    show(safety({ review: { ...liveReview(REVISION), stale: true } }));

    await waitFor(() => expect(bridge.folderReviewRefresh).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('cloud-folder-review-refreshing')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('cloud-folder-review-stale')),
    );
    expect(button('cloud-folder-review-reject').disabled).toBe(true);
    expect(bridge.folderReviewReject).not.toHaveBeenCalled();
  });

  test('a review that goes out of date for a reason only a file fix clears closes the Reject confirmation without rebuilding', async () => {
    let stale = false;
    const bridge = installBridge({
      status: () =>
        stale
          ? statusResult({
              review: summary({ stale: true }),
              freshness: {
                checked: true,
                stale: true,
                reasons: [{ code: 'local-path-refused', subject: 'notes/a.md' }],
              },
            })
          : statusResult(),
    });
    const user = userEvent.setup();
    const { show } = renderDialog(safety({ review: liveReview(REVISION) }));
    await waitFor(() => expect(button('cloud-folder-review-reject').disabled).toBe(false));
    await user.click(button('cloud-folder-review-reject'));
    await screen.findByRole('alertdialog');

    stale = true;
    show(safety({ review: { ...liveReview(REVISION), stale: true } }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const staleAlert = await screen.findByTestId('cloud-folder-review-stale');
    await waitFor(() => expect(document.activeElement).toBe(staleAlert));
    expect(button('cloud-folder-review-reject').disabled).toBe(true);
    expect(bridge.folderReviewRefresh).not.toHaveBeenCalled();
    expect(bridge.folderReviewReject).not.toHaveBeenCalled();
  });
});
