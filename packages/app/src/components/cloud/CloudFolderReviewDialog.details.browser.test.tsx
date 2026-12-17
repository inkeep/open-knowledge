import type {
  CloudFolderReviewEntry,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewPageResult,
  CloudFolderReviewResult,
  CloudFolderReviewStatusResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BRAIN_URL,
  installBridge,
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

const diffRender = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock('@pierre/diffs/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pierre/diffs/react')>()),
  MultiFileDiff: ({
    oldFile,
    newFile,
  }: {
    oldFile: { contents: string };
    newFile: { contents: string };
  }) => {
    if (diffRender.failure !== null) throw diffRender.failure;
    return <div data-testid="mock-diff" data-old={oldFile.contents} data-new={newFile.contents} />;
  },
}));

afterEach(() => {
  cleanup();
  diffRender.failure = null;
  uninstallBridge();
});

describe('reviewing bulk folder changes', () => {
  test('details split each kind of change into documents and attachments', async () => {
    installBridge({});
    const user = userEvent.setup();
    renderDialog();
    expect((await screen.findByTestId('cloud-folder-review-summary')).textContent).toBe(
      '9 deleted · 3 added · 1 renamed',
    );
    expect(screen.queryByTestId('cloud-folder-review-split')).toBeNull();
    await openDetails(user);
    const split = screen.getByTestId('cloud-folder-review-split');
    const deletions = within(split).getByTestId('cloud-folder-review-split-deletions');
    expect(deletions.textContent).toContain('Deletions');
    expect(deletions.textContent).toContain('7 documents · 2 attachments');
    expect(within(split).getByTestId('cloud-folder-review-split-additions').textContent).toContain(
      '2 documents · 1 attachment',
    );
    expect(within(split).getByTestId('cloud-folder-review-split-edits').textContent).toContain(
      '2 documents · 0 attachments',
    );
    expect(within(split).getByTestId('cloud-folder-review-split-renames').textContent).toContain(
      '1 document · 0 attachments',
    );
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
  });

  test('details also say when the review was kept paused and that links to renamed files update with it', async () => {
    installBridge({
      status: () =>
        statusResult({ review: summary({ keptPausedAtMs: 5_000, dependenciesPending: true }) }),
    });
    const user = userEvent.setup();
    renderDialog();
    await screen.findByTestId('cloud-folder-review-summary');
    expect(screen.queryByTestId('cloud-folder-review-kept')).toBeNull();
    await openDetails(user);
    expect(screen.getByTestId('cloud-folder-review-kept').textContent).toContain(
      'You chose to keep this paused on',
    );
    expect(
      screen.getByText(
        'Links in other documents that point to renamed files are updated as part of these changes.',
      ),
    ).toBeTruthy();
  });

  test('a deletion of a page that moved in the cloud names where the page is now', async () => {
    installBridge({
      pages: () =>
        page(
          [
            op('moved', 'delete', 'memes/archive/meme-019.md', {
              cloudPath: 'memes/Text memes/archive/meme-019.md',
            }),
            op('kept', 'delete', 'memes/archive/meme-020.md'),
          ],
          0,
          2,
        ),
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    const rows = await screen.findAllByTestId('cloud-folder-review-entry');

    expect(rows[0]?.textContent).toContain(
      'moved in the cloud to memes/Text memes/archive/meme-019.md',
    );
    expect(rows[1]?.textContent).not.toContain('moved in the cloud');
    await user.click(rows[0] as HTMLElement);
    expect((await screen.findByTestId('cloud-folder-review-deletes')).textContent).toBe(
      'This document was moved in the cloud to memes/Text memes/archive/meme-019.md. This deletes it there.',
    );
    await user.type(screen.getByLabelText('Search changes'), 'Text memes');
    const found = screen.getAllByTestId('cloud-folder-review-entry');
    expect(found).toHaveLength(1);
    expect(found[0]?.textContent).toContain('memes/archive/meme-019.md');
  });

  test('items load page by page and the list never claims completeness before the last page', async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      op(`op-${index}`, 'update', `notes/n${index}.md`),
    );
    const second = [op('op-50', 'delete', 'notes/last.md')];
    const bridge = installBridge({
      pages: (cursor) => (cursor === `${REVISION}:50` ? page(second, 50, 51) : page(first, 0, 51)),
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);

    expect((await screen.findByTestId('cloud-folder-review-partial')).textContent).toContain(
      '50 of 51 changes loaded',
    );
    expect(screen.getAllByTestId('cloud-folder-review-entry')).toHaveLength(50);
    await user.click(screen.getByTestId('cloud-folder-review-next'));
    await waitFor(() =>
      expect(bridge.folderReviewPage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bindingId: 'binding-1',
          generation: 7,
          revision: REVISION,
          cursor: `${REVISION}:50`,
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-review-partial')).toBeNull());
    await user.click(screen.getByTestId('cloud-folder-review-next'));
    const rows = await screen.findAllByTestId('cloud-folder-review-entry');
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute('data-deletes')).toBe('true');
    expect(screen.getByTestId('cloud-folder-review-range').textContent).toContain(
      'Showing 51–51 of 51',
    );
  });

  test('search filters loaded changes by path', async () => {
    installBridge({
      pages: () =>
        page([op('op-1', 'create', 'notes/alpha.md'), op('op-2', 'create', 'notes/beta.md')], 0, 2),
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    await screen.findAllByTestId('cloud-folder-review-entry');
    await user.type(screen.getByLabelText('Search changes'), 'beta');
    const rows = screen.getAllByTestId('cloud-folder-review-entry');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('notes/beta.md');
    await user.clear(screen.getByLabelText('Search changes'));
    await user.type(screen.getByLabelText('Search changes'), 'gamma');
    expect(screen.getByTestId('cloud-folder-review-empty').textContent).toContain(
      'No changes match this search.',
    );
  });

  test('each item kind shows its own detail: document diff, rename paths, deletion, attachment metadata, local effect and staged choice', async () => {
    const entries: CloudFolderReviewEntry[] = [
      op('doc', 'update', 'notes/doc.md'),
      op('ren', 'rename', 'notes/old.md'),
      op('del', 'delete', 'notes/gone.md'),
      op('img', 'update', 'images/pic.png', { lane: 'asset' }),
      op('link', 'update', 'other/outside.md', {
        derived: true,
        outsideBinding: true,
        localPresence: null,
      }),
      {
        kind: 'local-effect',
        value: {
          effectId: 'effect-1',
          kind: 'restore',
          conflictId: 'notes/plan',
          path: 'notes/plan.md',
          fromPath: null,
          expectedLocal: { kind: 'absent' },
          landDigest: 'x',
          cloudSource: { kind: 'version', itemId: 'i', version: 'v' },
          dependsOn: [],
        },
      },
      {
        kind: 'staged-choice',
        value: {
          conflictId: 'notes/plan',
          path: 'notes/plan.md',
          local: { kind: 'absent' },
          cloud: { kind: 'version', itemId: 'i', version: 'v' },
          strategy: 'cloud',
          manualDigest: null,
        },
      },
    ];
    const bridge = installBridge({
      pages: () => page(entries, 0, entries.length),
      item: (itemKey) => {
        if (itemKey === 'img')
          return {
            ok: true,
            local: { kind: 'asset', digest: 'sha-new', byteLength: 2048, contentType: 'image/png' },
            cloud: { kind: 'asset', digest: 'sha-old', byteLength: 1024, contentType: 'image/png' },
          };
        if (itemKey === 'effect-1')
          return {
            ok: true,
            local: { kind: 'absent' },
            cloud: { kind: 'document', text: 'restored' },
          };
        return {
          ok: true,
          local: { kind: 'document', text: 'local text' },
          cloud: { kind: 'document', text: 'cloud text' },
        };
      },
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    const rows = await screen.findAllByTestId('cloud-folder-review-entry');

    await user.click(rows[0] as HTMLElement);
    const diff = await screen.findByTestId('mock-diff');
    expect(diff.getAttribute('data-old')).toBe('cloud text');
    expect(diff.getAttribute('data-new')).toBe('local text');
    const panelId = rows[0]?.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(document.getElementById(panelId ?? '')?.contains(diff)).toBe(true);
    const item = screen.getByTestId('cloud-folder-review-item');
    expect(item.getAttribute('aria-busy')).toBe('false');
    expect(within(item).getByRole('status').textContent).toContain('Change details');
    expect(bridge.folderReviewItemContent).toHaveBeenLastCalledWith({
      projectUrl: BRAIN_URL,
      bindingId: 'binding-1',
      generation: 7,
      reviewId: 'review-1',
      revision: REVISION,
      itemKey: 'doc',
    });

    await user.click(rows[1] as HTMLElement);
    const rename = await screen.findByTestId('cloud-folder-review-rename');
    expect(rename.textContent).toContain('notes/old.md');
    expect(rename.textContent).toContain('notes/old.md.moved');

    await user.click(rows[2] as HTMLElement);
    expect((await screen.findByTestId('cloud-folder-review-deletes')).textContent).toContain(
      'This deletes notes/gone.md from the cloud.',
    );

    await user.click(rows[3] as HTMLElement);
    const asset = await screen.findByTestId('cloud-folder-review-asset');
    expect(within(asset).getByTestId('cloud-folder-review-asset-local').textContent).toContain(
      'sha-new',
    );
    expect(within(asset).getByTestId('cloud-folder-review-asset-cloud').textContent).toContain(
      'sha-old',
    );
    expect(within(asset).getByTestId('cloud-folder-review-asset-same').textContent).toContain(
      'The content differs',
    );

    await user.click(rows[4] as HTMLElement);
    expect(await screen.findByTestId('cloud-folder-review-outside')).toBeTruthy();

    await user.click(rows[5] as HTMLElement);
    const local = await screen.findByTestId('cloud-folder-review-item');
    expect(within(local).getByTestId('cloud-folder-review-item-side').textContent).toContain(
      'On this device',
    );
    const restored = await within(local).findByTestId('mock-diff');
    expect(restored.getAttribute('data-old')).toBe('');
    expect(restored.getAttribute('data-new')).toBe('restored');

    await user.click(rows[6] as HTMLElement);
    expect((await screen.findByTestId('cloud-folder-review-choice')).textContent).toContain(
      'Staged choice: Use the cloud version.',
    );
  });

  test.each(['success', 'refused'] as const)(
    'detail announcements wait for a successful response (%s)',
    async (reply) => {
      const pending = Promise.withResolvers<CloudFolderReviewItemContentResult>();
      installBridge({
        pages: () => page([op('op-1', 'update', 'notes/a.md')], 0, 1),
        item: () => pending.promise,
      });
      const user = userEvent.setup();
      renderDialog();
      await openDetails(user);
      const [row] = await screen.findAllByTestId('cloud-folder-review-entry');
      await user.click(row as HTMLElement);
      const item = await screen.findByTestId('cloud-folder-review-item');
      expect(item.getAttribute('aria-busy')).toBe('true');
      expect(within(item).queryByText(/Change details loaded/)).toBeNull();
      expect(within(item).getByRole('status', { name: 'Loading' })).toBeTruthy();
      pending.resolve(
        reply === 'success'
          ? {
              ok: true,
              local: { kind: 'document', text: 'after' },
              cloud: { kind: 'document', text: 'before' },
            }
          : { ok: false, reason: 'busy', message: 'the reader is busy' },
      );
      await waitFor(() => expect(item.getAttribute('aria-busy')).toBe('false'));
      if (reply === 'success') {
        expect(within(item).getByRole('status').textContent).toBe(
          'Change details loaded for notes/a.md.',
        );
        expect(within(item).queryByRole('alert')).toBeNull();
      } else {
        expect(within(item).queryByText(/Change details loaded/)).toBeNull();
        expect(within(item).getByRole('alert')).toBeTruthy();
      }
    },
  );

  test('a document diff that fails to render, including a failed chunk load, shows the new text instead and leaves the rest of the review usable', async () => {
    installBridge({
      pages: () => page([op('doc', 'update', 'notes/doc.md')], 0, 1),
      item: () => ({
        ok: true,
        local: { kind: 'document', text: 'local text' },
        cloud: { kind: 'document', text: 'cloud text' },
      }),
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    const [row] = await screen.findAllByTestId('cloud-folder-review-entry');
    await user.click(row as HTMLElement);
    expect((await screen.findByTestId('mock-diff')).getAttribute('data-new')).toBe('local text');
    cleanup();

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      diffRender.failure = new TypeError(
        'Failed to fetch dynamically imported module: https://ok.example.com/assets/diff-lang.js',
      );
      renderDialog();
      await openDetails(user);
      const [failing] = await screen.findAllByTestId('cloud-folder-review-entry');
      await user.click(failing as HTMLElement);
      expect(await screen.findByText('local text')).toBeTruthy();
      expect(screen.queryByTestId('mock-diff')).toBeNull();
      expect(screen.queryByTestId('cloud-folder-review-diff')).toBeNull();
      expect(screen.getAllByTestId('cloud-folder-review-entry')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Apply changes' })).toBeTruthy();
    } finally {
      consoleError.mockRestore();
    }
  });

  test('apply sends the exact review id, revision and generation', async () => {
    const bridge = installBridge({});
    const user = userEvent.setup();
    renderDialog();
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    await waitFor(() =>
      expect(bridge.folderReviewApprove).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: REVISION,
      }),
    );
    expect(await screen.findByTestId('cloud-folder-review-applied')).toBeTruthy();
  });

  test('a zero-change review offers Resume sync instead of Apply and sends the exact review', async () => {
    const bridge = installBridge({
      status: () => statusResult({ review: summary({ zeroChange: true }) }),
      pages: () => page([], 0, 0),
    });
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog();
    expect((await screen.findByTestId('cloud-folder-review-zero')).textContent).toContain(
      'No local changes to apply',
    );
    expect(screen.queryByTestId('cloud-folder-review-apply')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-review-reject')).toBeNull();
    const resume = screen.getByTestId('cloud-folder-review-resume');
    await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false));
    await user.click(resume);
    await waitFor(() =>
      expect(bridge.folderReviewResume).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: REVISION,
      }),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  test('an approval the cloud cannot carry out yet explains that an update is needed and what it lacks', async () => {
    installBridge({
      approve: async () => ({
        ok: false,
        reason: 'upgrade-required',
        message: 'the cloud cannot apply these reviewed changes yet',
        status: safety(),
        review: summary(),
        staleReasons: [],
        missingVariants: ['document_delete', 'asset_rename'],
      }),
    });
    const user = userEvent.setup();
    renderDialog();
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    const notice = await screen.findByTestId('cloud-folder-review-notice');
    expect(notice.textContent).toContain(
      'The cloud needs an update before it can apply these changes. Nothing was changed, and folder sync stays paused.',
    );
    expect(within(notice).getByTestId('cloud-folder-review-missing').textContent).toContain(
      'Deleting documents',
    );
    expect(within(notice).getByTestId('cloud-folder-review-missing').textContent).toContain(
      'Renaming attachments',
    );
    expect(screen.queryByTestId('cloud-folder-review-applied')).toBeNull();
  });

  test('outcome categories stay separate and unknown outcomes read as checking, never as failed', async () => {
    installBridge({});
    renderDialog(
      safety({
        holds: [
          { kind: 'batch-interrupted', since: 1, detail: {} },
          { kind: 'bulk-review-required', since: 1, detail: {} },
        ],
        pendingOutcomeCount: 2,
        outcomes: { applied: 10, refused: 1, checking: 2, notAttempted: 7, interrupted: true },
      }),
    );
    const outcomes = await screen.findByTestId('cloud-folder-outcomes');
    expect(within(outcomes).getByTestId('cloud-folder-outcome-applied').textContent).toContain(
      'Applied10',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcome-refused').textContent).toContain(
      'Not applied1',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcome-checking').textContent).toContain(
      'Checking outcome2',
    );
    expect(
      within(outcomes).getByTestId('cloud-folder-outcome-not-attempted').textContent,
    ).toContain('Not attempted7');
    expect(within(outcomes).getByTestId('cloud-folder-outcomes-checking').textContent).toContain(
      'Checking whether 2 changes were applied',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcomes-interrupted').textContent).toContain(
      'The remaining changes need a fresh review.',
    );
    expect(outcomes.textContent).not.toMatch(/failed/i);
  });

  test('keep paused records the choice and closes without applying anything', async () => {
    const bridge = installBridge({});
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog();
    await screen.findByTestId('cloud-folder-review-summary');
    await user.click(screen.getByTestId('cloud-folder-review-keep-paused'));
    await waitFor(() =>
      expect(bridge.folderReviewKeepPaused).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
      }),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(bridge.folderReviewApprove).not.toHaveBeenCalled();
  });
});

test.each(['notes/linked.md', 'images/linked.png'])(
  'a refused file %s has removal or exclusion guidance',
  async (path) => {
    installBridge({
      status: () =>
        statusResult({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: [{ code: 'local-path-refused', subject: path }],
          },
        }),
    });
    renderDialog();
    const stale = await screen.findByTestId('cloud-folder-review-stale');
    expect(stale.textContent).toContain(path);
    expect(
      stale.textContent?.split(
        `${path} can't be read safely. Remove this file from the synced folder or exclude it before reviewing again.`,
      ),
    ).toHaveLength(2);
    expect(stale.textContent).toContain('Remove');
    expect(stale.textContent).toContain('exclude');
    expect(stale.textContent).not.toContain('Refresh');
    expect(stale.textContent).not.toContain('attachment');
    expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
      true,
    );
  },
);

test.each(['notes/linked.md', 'images/linked.png'])(
  'a stale approval refusal for %s keeps file repair guidance',
  async (path) => {
    installBridge({
      approve: async () => ({
        ok: false,
        reason: 'review-stale',
        message: 'stale',
        status: safety(),
        review: summary(),
        staleReasons: [{ code: 'local-path-refused', subject: path }],
        missingVariants: [],
      }),
    });
    const user = userEvent.setup();
    renderDialog();
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    const notice = await screen.findByTestId('cloud-folder-review-stale');
    expect(notice.textContent).toContain(path);
    expect(
      notice.textContent?.split(
        `${path} can't be read safely. Remove this file from the synced folder or exclude it before reviewing again.`,
      ),
    ).toHaveLength(2);
    expect(notice.textContent).toContain('exclude');
    expect(notice.textContent).not.toContain('Refresh');
    expect(notice.textContent).not.toContain('attachment');
  },
);

test.each([
  { code: 'local-unreadable' as const, remedy: 'UTF-8' },
  { code: 'unsupported-attachment' as const, remedy: 'supported' },
])('a $code refusal explains its remedy without a refresh loop', async ({ code, remedy }) => {
  installBridge({
    status: () =>
      statusResult({
        review: summary({ stale: true }),
        freshness: {
          checked: true,
          stale: true,
          reasons: [{ code, subject: 'notes/problem.md' }],
        },
      }),
  });
  renderDialog();
  const stale = await screen.findByTestId('cloud-folder-review-stale');
  expect(stale.textContent).toContain('notes/problem.md');
  expect(stale.textContent).toContain(remedy);
  expect(stale.textContent).not.toContain('Refresh');
  expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
    true,
  );
});

test.each([
  ['local-unreadable', 'read'],
  ['cloud-unavailable', 'cloud'],
  ['authentication-required', 'Sign in'],
  ['admission-changed', 'ignore'],
  ['held', 'pause'],
  ['unsupported-local-choice', 'choice'],
  ['registration-incompatible', 'Update OpenKnowledge'],
  ['registration-refused', 'register'],
  ['start-failed', 'Try again'],
  ['cloud-access-refused', 'Check your brain access'],
  ['client-update-required', 'Update OpenKnowledge'],
  ['binding-refused', 'Contact support'],
  ['cloud-incompatible', 'contact support'],
  ['cloud-refused', 'Check your brain in the cloud'],
  ['registration-pending', 'retries automatically'],
  ['folder-unavailable', 'Restore access to the folder'],
  ['check-failed', 'review couldn'],
  ['cloud-retryable', 'Wait'],
] as const)(
  'a failed approval explains typed %s without daemon prose',
  async (failureCode, remedy) => {
    installBridge({
      approve: async () => ({
        ok: false,
        reason: 'failed',
        failureCode,
        message: 'raw daemon diagnostic',
        status: safety(),
        review: summary(),
        staleReasons: [],
        missingVariants: [],
      }),
    });
    const user = userEvent.setup();
    renderDialog();
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    const notice = await screen.findByTestId('cloud-folder-review-notice');
    expect(notice.textContent).toContain(remedy);
    expect(notice.textContent).not.toContain('raw daemon diagnostic');
    expect(notice.textContent).not.toContain("Folder sync couldn't do that. Try again.");
  },
);

test('an open review asks only for the update once an update stops sync, through the status reread that follows', async () => {
  const pending = safety({
    holds: [
      ...safety().holds,
      {
        kind: 'outcome-checking',
        since: 1,
        detail: { cause: 'batch-registration', registrations: 1, pending: 0 },
      },
    ],
  });
  let halted = false;
  const bridge = installBridge({
    status: () =>
      halted
        ? statusResult({
            freshness: {
              checked: false,
              why: 'check-failed',
              failureCode: 'client-update-required',
            },
          })
        : statusResult(),
    approve: async () => ({
      ok: false,
      reason: 'failed',
      failureCode: 'registration-pending',
      message: 'raw daemon diagnostic',
      status: pending,
      review: summary(),
      staleReasons: [],
      missingVariants: [],
    }),
  });
  const user = userEvent.setup();
  const dialog = renderDialog();
  const apply = await screen.findByTestId('cloud-folder-review-apply');
  await waitFor(() => expect(apply).toBeEnabled());
  await user.click(apply);
  const notice = await screen.findByTestId('cloud-folder-review-notice');
  expect(notice.textContent).toContain('retries automatically');

  const earlier = { since: 2, detail: { cause: 'variants-missing' } };
  const upgrade = { kind: 'protocol-upgrade-required', ...earlier };
  dialog.show(safety({ holds: [...pending.holds, upgrade] }));
  expect(notice.textContent).toContain('retries automatically');

  halted = true;
  const reads = bridge.folderReviewStatus.mock.calls.length;
  dialog.show(
    safety({
      generation: 8,
      holds: [
        ...pending.holds,
        { ...upgrade, causes: [earlier, { since: 3, detail: { cause: 'client-outdated' } }] },
      ],
    }),
  );
  await waitFor(() => expect(bridge.folderReviewStatus.mock.calls.length).toBeGreaterThan(reads));
  await waitFor(() => expect(screen.getByTestId('cloud-folder-review-apply')).toBeDisabled());
  const content = screen.getByRole('dialog').textContent ?? '';
  expect(screen.getByTestId('cloud-folder-review-notice').textContent).toContain(
    'Update OpenKnowledge',
  );
  expect(content).not.toMatch(/retries automatically|Try again/);
  expect(content.split('Update OpenKnowledge before applying this review').length - 1).toBe(1);
});

test('dependency gaps name the affected rename and cause with a next step', async () => {
  installBridge({
    status: () =>
      statusResult({
        review: summary({ stale: true }),
        freshness: {
          checked: true,
          stale: true,
          reasons: [
            {
              code: 'dependencies-incomplete',
              subject: 'notes/moved.md',
              dependency: { path: 'notes/moved.md', reason: 'too-large' },
            },
          ],
        },
      }),
  });
  renderDialog();
  const stale = await screen.findByTestId('cloud-folder-review-stale');
  expect(stale.textContent).toContain('notes/moved.md');
  expect(stale.textContent).toContain('Too many related documents');
  expect(stale.textContent).toContain('Undo this rename');
  expect(stale.textContent).not.toContain('Refresh');
});

test('an unavailable admission check does not claim that unchanged files or ignore rules changed', async () => {
  installBridge({
    approve: async () => ({
      ok: false,
      reason: 'failed',
      failureCode: 'admission-changed',
      message: 'raw EIO policy diagnostic',
      status: safety(),
      review: summary(),
      staleReasons: [],
      missingVariants: [],
    }),
  });
  const user = userEvent.setup();
  renderDialog();
  const apply = await screen.findByTestId('cloud-folder-review-apply');
  await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
  await user.click(apply);
  const notice = await screen.findByTestId('cloud-folder-review-notice');
  expect(notice.textContent).toContain("excluded or can't be checked safely");
  expect(notice.textContent).toContain('Check the ignore rules and file access');
  expect(notice.textContent).toContain('then try again');
  expect(notice.textContent).toContain('Nothing in this batch was applied');
  expect(notice.textContent).not.toContain('ignore rules changed');
  expect(notice.textContent).not.toContain('raw EIO policy diagnostic');
});

test('a stale approval and subsequent stale status share one warning and one remedy per file across the dialog', async () => {
  const paths = ['notes/refused.md', 'images/refused.png'];
  const reasons = paths.map((subject) => ({ code: 'local-path-refused' as const, subject }));
  let declined = false;
  const reload = Promise.withResolvers<CloudFolderReviewStatusResult>();
  const pageReload = Promise.withResolvers<CloudFolderReviewPageResult>();
  const bridge = installBridge({
    status: () => (declined ? reload.promise : statusResult()),
    approve: async () => {
      declined = true;
      return {
        ok: false,
        reason: 'review-stale',
        message: 'stale',
        status: safety(),
        review: summary({ stale: true }),
        staleReasons: reasons,
        missingVariants: [],
      };
    },
  });
  const user = userEvent.setup();
  renderDialog();
  await openDetails(user);
  const apply = await screen.findByTestId('cloud-folder-review-apply');
  await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
  await screen.findByText('notes/a.md', { exact: true });
  const announcements: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (
        record.type === 'characterData' &&
        record.target.parentElement?.closest('[role="alert"]') !== null &&
        paths.some((path) => record.target.textContent?.includes(path))
      )
        announcements.push(record.target.textContent ?? '');
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const alert = node.matches('[role="alert"]')
          ? node
          : (node.closest('[role="alert"]') ?? node.querySelector('[role="alert"]'));
        if (alert !== null && paths.some((path) => node.textContent?.includes(path)))
          announcements.push(node.textContent ?? '');
      }
    }
  });
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  try {
    await user.click(apply);
    await waitFor(() => expect(bridge.folderReviewStatus).toHaveBeenCalledTimes(2));
    const warning = screen.getByRole('alert');
    expect(warning.textContent).toContain(paths[0]);
    const originalReasons = paths.map((path) =>
      within(warning).getByText(
        `${path} can't be read safely. Remove this file from the synced folder or exclude it before reviewing again.`,
      ),
    );
    bridge.folderReviewPage.mockReturnValueOnce(pageReload.promise);
    reload.resolve(
      statusResult({
        review: summary({ stale: true }),
        freshness: {
          checked: true,
          stale: true,
          reasons: [...reasons, { code: 'local-changed', subject: 'notes/changed.md' }],
        },
      }),
    );
    await screen.findByText(/notes\/changed.md changed/);
    expect(screen.queryByText('notes/a.md', { exact: true })).toBeNull();
    expect(screen.getByRole('dialog').textContent).not.toContain("it can't be applied");
    pageReload.resolve(page([op('op-1', 'create', 'notes/a.md')], 0, 1));
    await screen.findByText('notes/a.md', { exact: true });
    expect.soft(screen.getByTestId('cloud-folder-review-stale')).toBe(warning);
    expect.soft(warning.getAttribute('aria-atomic')).toBe('false');
    for (const row of originalReasons)
      expect
        .soft(
          within(screen.getByTestId('cloud-folder-review-stale')).getByText(row.textContent ?? ''),
        )
        .toBe(row);
    for (const path of paths)
      expect.soft(announcements.filter((text) => text.includes(path))).toHaveLength(1);
  } finally {
    observer.disconnect();
  }
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
  for (const path of paths) {
    const remedy = `${path} can't be read safely. Remove this file from the synced folder or exclude it before reviewing again.`;
    expect(dialog.textContent?.split(remedy)).toHaveLength(2);
    expect(dialog.textContent?.split(path)).toHaveLength(2);
  }
  expect(dialog.textContent?.split('notes/changed.md')).toHaveLength(2);
  expect(dialog.textContent).toContain("it can't be applied");
});

test.each([
  ['too-large', 'Undo', true],
  ['busy', 'Wait', false],
  ['missing', 'Restore', true],
  ['unsupported', 'Update', true],
  ['unanswered', 'check again', false],
  ['renamed-document-also-edited', 'Undo', false],
  ['linking-document-also-changed', 'Undo', false],
  ['unknown', 'Undo', true],
] as const)(
  'typed dependency %s names its path and gives a cause-specific action',
  async (reason, action, noRefresh) => {
    installBridge({
      status: () =>
        statusResult({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: [
              {
                code: 'dependencies-incomplete',
                subject: 'notes/renamed.md',
                dependency: { path: 'notes/renamed.md', reason },
              },
            ],
          },
        }),
    });
    renderDialog();
    const warning = await screen.findByTestId('cloud-folder-review-stale');
    expect(warning.textContent).toContain('notes/renamed.md');
    expect(warning.textContent).toContain(action);
    expect(warning.textContent).not.toContain(`(${reason})`);
    if (noRefresh) expect(warning.textContent).not.toContain('Refresh');
  },
);

test.each([
  ['cloud-unavailable', 'Check your connection'],
  ['authentication-required', 'Sign in again'],
  ['folder-unavailable', 'Restore access to the folder'],
  ['check-failed', 'review couldn'],
] as const)(
  'unchecked freshness renders %s without missing-folder advice',
  async (failureCode, remedy) => {
    installBridge({
      status: () =>
        statusResult({ freshness: { checked: false, why: 'root-unavailable', failureCode } }),
    });
    renderDialog();
    const note = await screen.findByTestId('cloud-folder-review-freshness');
    expect(note.textContent).toContain(remedy);
    expect(note.textContent).not.toContain('folder is missing');
    expect(note.textContent).not.toContain('Reconnect');
    expect((screen.getByTestId('cloud-folder-review-apply') as HTMLButtonElement).disabled).toBe(
      true,
    );
  },
);

test.each(['status', 'page'] as const)(
  'a %s refusal renders its typed check failure',
  async (surface) => {
    const refused = {
      ok: false as const,
      reason: 'failed' as const,
      failureCode: 'authentication-required' as const,
      message: 'raw service diagnostic',
      status: safety(),
      review: summary(),
      staleReasons: [],
      missingVariants: [],
    };
    installBridge(surface === 'status' ? { status: () => refused } : { pages: () => refused });
    renderDialog();
    if (surface === 'page') await openDetails(userEvent.setup());
    await screen.findByText(/Sign in again/);
    expect(screen.getByRole('dialog').textContent).not.toContain('raw service diagnostic');
  },
);

test.each(['ready', 'failed', 'empty'] as const)(
  'stale warning stays truthful through loading and a %s status reload',
  async (outcome) => {
    const path = 'notes/refused.md';
    const reasons = [{ code: 'local-path-refused' as const, subject: path }];
    const reload = Promise.withResolvers<CloudFolderReviewStatusResult>();
    let declined = false;
    const bridge = installBridge({
      status: () => (declined ? reload.promise : statusResult()),
      approve: async () => {
        declined = true;
        return {
          ok: false,
          reason: 'review-stale',
          message: 'stale',
          status: safety(),
          review: summary({ stale: true }),
          staleReasons: reasons,
          missingVariants: [],
        };
      },
    });
    const user = userEvent.setup();
    renderDialog();
    await openDetails(user);
    expect(screen.getByTestId('cloud-folder-review-search')).toBeTruthy();
    const apply = await screen.findByTestId('cloud-folder-review-apply');
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    await user.click(apply);
    await waitFor(() => expect(bridge.folderReviewStatus).toHaveBeenCalledTimes(2));
    const warning = screen.getByTestId('cloud-folder-review-stale');
    const remedy = within(warning).getByText(/notes\/refused.md can't be read safely/);
    expect(screen.queryByTestId('cloud-folder-review-search')).toBeNull();
    expect(warning.textContent).not.toContain('You can still look through it');
    reload.resolve(
      outcome === 'failed'
        ? {
            ok: false,
            reason: 'failed',
            failureCode: 'authentication-required',
            message: 'raw failure',
            status: safety(),
            review: summary(),
            staleReasons: [],
            missingVariants: [],
          }
        : outcome === 'empty'
          ? statusResult({ review: null, freshness: null })
          : statusResult({
              review: summary({ stale: true }),
              freshness: { checked: true, stale: true, reasons },
            }),
    );
    if (outcome === 'ready') {
      await screen.findByTestId('cloud-folder-review-search');
      await waitFor(() => expect(warning.textContent).toContain('You can still look through it'));
    } else {
      const result = await screen.findByTestId(
        outcome === 'failed' ? 'cloud-folder-review-failed' : 'cloud-folder-review-none',
      );
      expect(warning.textContent).not.toContain('You can still look through it');
      if (outcome === 'failed') {
        expect(warning.contains(result)).toBe(true);
        expect(result.textContent).toContain('Sign in again');
      }
    }
    expect(screen.getByTestId('cloud-folder-review-stale')).toBe(warning);
    expect(within(warning).getByText(/notes\/refused.md can't be read safely/)).toBe(remedy);
    expect(screen.getAllByRole('alert')).toEqual([warning]);
  },
);

test.each(['loading', 'failed', 'empty'] as const)(
  'a stale review with %s entries does not promise browsing',
  async (listing) => {
    const waiting = new Promise<CloudFolderReviewPageResult>(() => {});
    const bridge = installBridge({
      status: () =>
        statusResult({
          review: summary({ stale: true }),
          freshness: {
            checked: true,
            stale: true,
            reasons: [{ code: 'local-changed', subject: 'notes/changed.md' }],
          },
        }),
      refresh: () => new Promise<CloudFolderReviewResult>(() => {}),
    });
    bridge.folderReviewPage.mockImplementation(async () =>
      listing === 'loading'
        ? waiting
        : listing === 'failed'
          ? {
              ok: false,
              reason: 'failed',
              message: 'failed',
              status: safety(),
              review: summary(),
              staleReasons: [],
              missingVariants: [],
            }
          : page([], 0, 0),
    );
    renderDialog();
    await openDetails(userEvent.setup());
    const warning = await screen.findByTestId('cloud-folder-review-stale');
    await waitFor(() => expect(bridge.folderReviewPage).toHaveBeenCalledTimes(1));
    if (listing === 'failed') await screen.findByText("Folder sync couldn't do that. Try again.");
    if (listing === 'empty') await screen.findByTestId('cloud-folder-review-empty');
    expect(warning.textContent).not.toContain('You can still look through it');
    expect(warning.textContent).toContain('rebuilt from the current changes');
    expect(screen.getAllByRole('alert')).toEqual([warning]);
  },
);
