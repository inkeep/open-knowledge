import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SyncStatusIndicator } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { saveRecoveredEditAsDocument } from './recovered-edits-save';
import { clearRecoveryFailure } from './recovery-failure';
import { localBrainScope } from './stored-names.test-helper';

vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));

const scope = { namespace: '/projects/recovery-notice', storageScope: localBrainScope() };

afterEach(async () => {
  cleanup();
  toast.clearAll();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const edit of await readRecoveredEdits(scope)) await removeRecoveredEdit(scope, edit.id);
});

function visibleToastTitles() {
  return shownNotices().map(({ title }) => title);
}

function confirmDiscard() {
  return page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Discard copy', exact: true })
    .click();
}

function captureDownloads() {
  const saved: { name: string; blob: Blob }[] = [];
  let pending: Blob | undefined;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((value: Blob | MediaSource) => {
    if (!(value instanceof Blob)) throw new Error('Expected a Blob');
    pending = value;
    return 'blob:recovered';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    if (pending !== undefined) saved.push({ name: this.download, blob: pending });
  });
  return saved;
}

test('the protected recovery notice downloads its stored bytes and discards only that copy', async () => {
  const markdown = 'Preserved 😀 draft\n';
  const edit = await saveRecoveredEdit(scope, {
    documentPath: 'draft.md',
    branch: 'main',
    markdown,
    reason: 'document-deleted',
    editorKind: undefined,
  });
  const other = await saveRecoveredEdit(scope, {
    documentPath: 'other.md',
    branch: 'main',
    markdown: 'Different bytes',
    editorKind: undefined,
  });
  const stored = (await readRecoveredEdits(scope)).find(({ id }) => id === edit.id);
  if (!stored) throw new Error('Expected persisted draft');
  const saved = captureDownloads();
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(scope, stored);
  const card = page.getByRole('dialog', {
    name: 'Unsent edits to draft were saved on this device because the document was deleted elsewhere.',
  });
  await expect.element(card).toBeVisible();
  await expect.element(card.getByRole('button', { name: 'Close toast' })).not.toBeInTheDocument();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  await card.getByRole('button', { name: 'Copy message' }).click();
  expect(write).toHaveBeenCalledWith(
    'Unsent edits to draft were saved on this device because the document was deleted elsewhere.',
  );
  const originalCard = card.element();
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const translated = page.getByRole('dialog', {
    name: 'Los cambios sin enviar de draft se guardaron en este dispositivo porque el documento se eliminó en otro lugar.',
  });
  await expect.element(translated).toBeVisible();
  expect(translated.element()).toBe(originalCard);
  await expect
    .element(translated.getByRole('button', { name: 'Guardar como documento nuevo' }))
    .toBeEnabled();
  await expect
    .element(translated.getByRole('button', { name: 'Descartar copia de recuperación' }))
    .toBeEnabled();
  await translated.getByRole('button', { name: 'Descargar copia de recuperación' }).click();
  await dynamicActivate('en');
  expect(saved.map(({ name }) => name)).toEqual(['draft-unsaved.md']);
  expect(await saved[0]?.blob.text()).toBe(markdown);
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  await expect.element(card).toBeVisible();
  const discard = card.getByRole('button', { name: 'Discard recovery copy' });
  const invoker = discard.element();
  await discard.click();
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  const question = page.getByRole('alertdialog', { name: 'Discard the recovery copy of draft?' });
  const keep = question.getByRole('button', { name: 'Keep copy' });
  await expect.element(keep).toHaveFocus();
  await keep.click();
  await expect.element(page.elementLocator(invoker)).toHaveFocus();
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  await discard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([other]);
});

test('an unsuccessful save leaves the rendered retry and discard buttons reachable', async () => {
  const edit = await saveRecoveredEdit(scope, {
    documentPath: 'offline.md',
    branch: 'main',
    markdown: 'draft',
    editorKind: undefined,
  });
  vi.mocked(saveRecoveredEditAsDocument).mockRejectedValue(new TypeError('Failed to fetch'));
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(scope, edit);
  await userEvent.click(await screen.findByRole('button', { name: 'Save as new document' }));
  expect(
    await screen.findByText(
      'Could not save a new document. Your recovery copy is still on this device. Try again when connected.',
    ),
  ).toBeTruthy();
  const failure = page.getByRole('dialog', { name: /Could not save a new document/ });
  await expect.element(failure).toBeVisible();
  await failure.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(failure).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  await userEvent.click(await screen.findByRole('button', { name: 'Save as new document' }));
  await waitFor(() => expect(saveRecoveredEditAsDocument).toHaveBeenCalledTimes(2));
  await userEvent.click(await screen.findByRole('button', { name: 'Discard recovery copy' }));
  await confirmDiscard();
  await waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([]));
});

test('the standalone recovery failure reports a pending retry and keeps the notice when that retry fails', async ({
  onTestFinished,
}) => {
  const edits = 'one unsent draft';
  const { signal } = new AbortController();
  const pending = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  let attempts = 0;
  onTestFinished(() => {
    clearRecoveryFailure(edits, signal);
    pending.resolve();
    next.resolve();
  });
  renderWithI18n(<BaseToaster />);
  showRecoveryFailure(edits, signal, () => {
    attempts += 1;
    return attempts === 1 ? pending.promise : next.promise;
  });
  const card = page.getByRole('dialog', { name: "Couldn't save a recovery copy" });
  await card.getByRole('button', { name: 'Try again' }).click();
  const busy = card.getByRole('button', { name: 'Trying again' });
  await expect.element(busy).toBeDisabled();
  await userEvent.keyboard('{Enter}{Space}');
  expect(attempts).toBe(1);
  pending.resolve();
  await expect
    .element(card)
    .toHaveAccessibleDescription(
      "Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open. Still couldn't keep a copy.",
    );
  await expect.element(card.getByRole('button', { name: 'Try again' })).toBeEnabled();
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect.element(busy).toBeDisabled();
  expect(card.element()).toHaveAccessibleDescription(/Still couldn't keep a copy/);
});

test('a persisted refused edit can be downloaded from the sync status after the original editor is gone', async () => {
  const originalViewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(originalViewport.width, originalViewport.height));
  await page.viewport(320, 800);
  const markdown = 'Preserved 😀 source';
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const edit = await saveRecoveredEdit(shownScope, {
    documentPath: 'Fieldwork/refused.md',
    branch: 'main',
    markdown,
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, edit.id));
  const other = await saveRecoveredEdit(shownScope, {
    documentPath: 'Planning/refused.md',
    branch: 'main',
    markdown: 'Different field notes',
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, other.id));
  const saved = captureDownloads();
  const restored = (await readRecoveredEdits(shownScope)).find(
    (candidate) => candidate.id === edit.id,
  );
  if (!restored) throw new Error('Expected persisted copy');
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator
        issues={[{ kind: 'save-refused', documentPaths: [edit.documentPath, other.documentPath] }]}
        brain="local"
      />
    </>,
  );
  await waitFor(() => expect(visibleToastTitles()).toEqual(["Couldn't save 2 pages"]));
  showRecoveredEdit(shownScope, restored);
  showRecoveredEdit(shownScope, other);
  await userEvent.click(screen.getByRole('button', { name: 'Show' }));
  const popover = await screen.findByTestId('sync-status-popover');
  await page
    .elementLocator(popover)
    .getByRole('button', { name: 'Download recovery copy of Fieldwork/refused' })
    .click();

  expect(saved.map(({ name }) => name)).toEqual(['refused-recovery.md']);
  expect(await saved[0]?.blob.text()).toBe(markdown);
  expect(await readRecoveredEdits(shownScope)).toContainEqual(edit);
  expect(visibleToastTitles()).toEqual(["Couldn't save 2 pages"]);
  const discard = page.getByRole('button', { name: 'Discard recovery copy of Fieldwork/refused' });
  const invoker = discard.element();
  await discard.click();
  const question = page.getByRole('alertdialog', { name: 'Discard the recovery copy of refused?' });
  await expect.element(question).toHaveAccessibleDescription(/Fieldwork\/refused/);
  await expect.element(question.getByRole('button', { name: 'Keep copy' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.elementLocator(invoker)).toHaveFocus();
  expect(await readRecoveredEdits(shownScope)).toEqual(expect.arrayContaining([edit, other]));
  await discard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(discard).not.toBeInTheDocument();
  expect(await readRecoveredEdits(shownScope)).toEqual([other]);
  await page.getByRole('button', { name: 'Download recovery copy of refused' }).click();
  expect(await saved[1]?.blob.text()).toBe(other.markdown);
  const lastDiscard = page.getByRole('button', { name: 'Discard recovery copy of refused' });
  await lastDiscard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(lastDiscard).not.toBeInTheDocument();
  expect(await readRecoveredEdits(shownScope)).toEqual([]);
});

test('two stored versions of one path identify the chosen text before it is discarded', async () => {
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const documentPath = 'Fieldwork/Plan (final).md';
  const create = (markdown: string) =>
    saveRecoveredEdit(shownScope, {
      documentPath,
      branch: 'main',
      reason: 'edit-refused',
      editorKind: undefined,
      markdown,
    });
  const shared = '# Survey notes\n'.repeat(12);
  const first = await create(`${shared}Meet at the north entrance.`);
  const second = await create(`${shared}Meet at the south entrance.`);
  onTestFinished(async () => {
    await removeRecoveredEdit(shownScope, first.id);
    await removeRecoveredEdit(shownScope, second.id);
  });
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator
        issues={[{ kind: 'save-refused', documentPaths: [documentPath] }]}
        brain="local"
      />
    </>,
  );
  for (const copy of await readRecoveredEdits(shownScope)) showRecoveredEdit(shownScope, copy);
  await page.getByTestId('sync-status-dot').click();
  const rows = page.getByTestId('sync-status-recovery-copies').getByRole('listitem');
  await expect.element(rows).toHaveLength(2);
  const north = rows.filter({ hasText: 'north entrance' });
  const south = rows.filter({ hasText: 'south entrance' });
  expect(
    rows
      .elements()
      .map((row) => row.textContent)
      .join(' '),
  ).toContain('north entrance');
  const discard = south.getByRole('button', { name: /Discard recovery copy of Plan \(final\)/ });
  expect(discard.element().ariaLabel).not.toBe(
    north.getByRole('button', { name: /Discard recovery/ }).element().ariaLabel,
  );
  await discard.click();
  const question = page.getByRole('alertdialog');
  await expect.element(question).toHaveAccessibleDescription(/south entrance/);
  await expect.element(question.getByRole('button', { name: 'Keep copy' })).toHaveFocus();
  expect(await readRecoveredEdits(shownScope)).toEqual(expect.arrayContaining([first, second]));
  await confirmDiscard();
  await expect.element(rows).toHaveLength(1);
  expect(await readRecoveredEdits(shownScope)).toEqual([first]);
  const saved = captureDownloads();
  await rows.getByRole('button', { name: /Download recovery copy/ }).click();
  expect(await saved[0]?.blob.text()).toBe(first.markdown);
  await rows.getByRole('button', { name: /Discard recovery/ }).click();
  await confirmDiscard();
  await expect.element(rows).toHaveLength(0);
});

test.each([
  [
    'edit-refused',
    'A recovery copy of src/evil\\u202etxt.exe is saved on this device after an edit was refused.',
  ],
  [
    'document-changed',
    'Unsent edits to src/evil\\u202etxt.exe were saved on this device because the document was changed elsewhere.',
  ],
  [
    'document-deleted',
    'Unsent edits to src/evil\\u202etxt.exe were saved on this device because the document was deleted elsewhere.',
  ],
  [
    'document-converted',
    'Unsent edits to src/evil\\u202etxt.exe were saved on this device because it was converted from a document to a file.',
  ],
  [
    'document-deleted-here',
    'You deleted src/evil\\u202etxt.exe while it had unsent edits. They were saved on this device.',
  ],
  [
    'merge-unavailable',
    'Unsent edits to src/evil\\u202etxt.exe were saved on this device because they could not be merged.',
  ],
] as const)(
  'a recovery notice for %s shows a bidi control in the file name escaped',
  async (reason, message) => {
    const edit = await saveRecoveredEdit(scope, {
      documentPath: 'src/evil‮txt.exe',
      branch: 'main',
      markdown: 'mine\n',
      reason,
      editorKind: undefined,
    });
    onTestFinished(() => removeRecoveredEdit(scope, edit.id));
    renderWithI18n(<BaseToaster />);
    showRecoveredEdit(scope, edit);

    expect(await screen.findByRole('heading', { name: message })).toBeVisible();
    expect(document.body.textContent).not.toContain('‮');
    await userEvent.click(screen.getByRole('button', { name: 'Discard recovery copy' }));
    await confirmDiscard();
    await expect.poll(() => readRecoveredEdits(scope)).toEqual([]);
  },
);

test('a refused edit names its page in the sync status with a bidi control escaped', async () => {
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const edit = await saveRecoveredEdit(shownScope, {
    documentPath: 'src/evil‮txt.exe',
    branch: 'main',
    markdown: 'mine\n',
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, edit.id));
  renderWithI18n(
    <SyncStatusIndicator
      issues={[{ kind: 'save-refused', documentPaths: [edit.documentPath] }]}
      brain="local"
    />,
  );
  showRecoveredEdit(shownScope, edit);
  await userEvent.click(screen.getByTestId('sync-status-dot'));

  expect(
    await screen.findByRole('button', { name: 'Download recovery copy of evil\\u202etxt.exe' }),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain('‮');
  await userEvent.click(
    screen.getByRole('button', { name: 'Discard recovery copy of evil\\u202etxt.exe' }),
  );
  await confirmDiscard();
  await expect.poll(() => readRecoveredEdits(shownScope)).toEqual([]);
});

test('large refused copies keep their open action in the sync status for destination-host admission', async () => {
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const edit = await saveRecoveredEdit(shownScope, {
    documentPath: 'too-big',
    branch: 'main',
    markdown: 'x'.repeat(524289),
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, edit.id));
  renderWithI18n(
    <SyncStatusIndicator
      issues={[{ kind: 'save-refused', documentPaths: ['too-big'] }]}
      brain="local"
    />,
  );
  showRecoveredEdit(shownScope, edit);
  await userEvent.click(screen.getByTestId('sync-status-dot'));
  expect(
    await screen.findByRole('button', { name: 'Download recovery copy of too-big' }),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save as new document from too-big' })).toBeTruthy();
  expect(saveRecoveredEditAsDocument).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Discard recovery copy of too-big' }));
  await confirmDiscard();
  await expect.poll(() => readRecoveredEdits(shownScope)).toEqual([]);
});

test.each([
  [
    'document-changed',
    'Unsent edits to plan were saved on this device because the document was changed elsewhere.',
  ],
] as const)(
  'unsent edits recovered because of %s go to the sync status, which explains why, with no separate notice',
  async (reason, why) => {
    const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
    const edit = await saveRecoveredEdit(shownScope, {
      documentPath: 'plan',
      branch: 'main',
      markdown: 'draft',
      reason,
      editorKind: undefined,
    });
    onTestFinished(() => removeRecoveredEdit(shownScope, edit.id));
    const saved = captureDownloads();
    renderWithI18n(
      <>
        <BaseToaster />
        <SyncStatusIndicator
          issues={[{ kind: 'edits-kept', documentPaths: ['plan'] }]}
          brain="local"
        />
      </>,
    );
    const aboutPlan = () => visibleToastTitles().filter((title) => title?.includes('plan'));
    await waitFor(() => expect(aboutPlan()).toEqual(['Kept unsent edits to plan']));
    showRecoveredEdit(shownScope, edit);

    await userEvent.click(screen.getByRole('button', { name: 'Show' }));
    const popover = await screen.findByTestId('sync-status-popover');
    await waitFor(() => expect(popover.textContent).toContain(why));
    expect(aboutPlan()).toEqual(['Kept unsent edits to plan']);
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Download recovery copy of plan' }),
    );
    expect(saved.map(({ name }) => name)).toEqual(['plan-unsaved.md']);
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Discard recovery copy of plan' }),
    );
    await confirmDiscard();
    await waitFor(async () => expect(await readRecoveredEdits(shownScope)).toEqual([]));
  },
);
