import type { HocuspocusProvider } from '@hocuspocus/provider';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { i18n } from '@/lib/i18n';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { toast } from '@/lib/toast';
import { DocumentExport } from './PageExportActions';

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionName: () => () => 'Jane Doe',
}));

const MARKDOWN = '# Launch plan\n\nShip the Acme beta on Monday.\n';

afterEach(() => {
  publishStudioPaths(new Set());
  presentPendingBrain(null);
  toast.clearAll();
  cleanup();
  vi.restoreAllMocks();
});

function providerWith(markdown: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return { document } as unknown as HocuspocusProvider;
}

function mountExport(documentPath = 'launch-plan', { printable = true } = {}) {
  render(
    <I18nProvider i18n={i18n}>
      <DocumentExport
        documentPath={documentPath}
        provider={providerWith(MARKDOWN)}
        printable={printable}
      />
      <BaseToaster />
    </I18nProvider>,
  );
}

async function openExportMenu() {
  await userEvent.click(screen.getByRole('button', { name: 'Copy page' }));
}

async function copyAsMarkdown() {
  await openExportMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy as Markdown' }));
}

describe('Copy as Markdown in the page export menu', () => {
  test('copies the page source and confirms in a toast that leaves the page out', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mountExport();

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Markdown copied', description: null },
      ]),
    );
    const confirmation = page.getByRole('dialog', { name: 'Markdown copied' });
    expect(confirmation.getByRole('button').elements()).toEqual([
      confirmation.getByRole('button', { name: 'Close toast' }).element(),
    ]);
    expect(written.mock.calls).toEqual([[MARKDOWN]]);
  });

  test('a refused copy says so in a red toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    mountExport();

    await copyAsMarkdown();

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't copy the Markdown", description: null },
      ]),
    );
  });
});

describe('Copy as Markdown while the Brain is being set up', () => {
  test('is held with the setup reason and copies nothing, then copies once setup finishes', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    presentPendingBrain('brain-being-set-up');
    mountExport();

    await openExportMenu();
    const item = await screen.findByRole('menuitem', { name: 'Copy as Markdown' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item).toHaveAccessibleDescription('Available when setup finishes.');
    await userEvent.click(item, { force: true });
    expect(item).toBeVisible();
    expect(written).not.toHaveBeenCalled();
    expect(shownNotices()).toEqual([]);

    presentPendingBrain(null);
    await vi.waitFor(() => expect(item.getAttribute('aria-disabled')).toBeNull());
    await userEvent.click(item);
    await vi.waitFor(() => expect(written.mock.calls).toEqual([[MARKDOWN]]));
  });
});

describe('Where the page export menu shows', () => {
  test('offers Export as PDF on a page that can print', async () => {
    mountExport();

    await openExportMenu();

    expect(await screen.findByRole('menuitem', { name: 'Export as PDF' })).toBeVisible();
  });

  test.each([
    ['a managed skill', '__skill__/project/release-notes'],
    ['an external skill', '__extskill__/release-notes'],
    ['a Mermaid diagram', 'flows/checkout.mmd'],
    ['an Excalidraw drawing', 'sketches/board.excalidraw'],
    ['a code file', 'scripts/build.py'],
  ])('is hidden on %s', (_kind, documentPath) => {
    mountExport(documentPath);
    expect(screen.queryByRole('button', { name: 'Copy page' })).toBeNull();
  });

  test("is hidden on a skill's SKILL.md in the Studio view and offered in its plain view", () => {
    publishStudioPaths(new Set(['.agents/skills/release-notes/SKILL']));
    mountExport('.agents/skills/release-notes/SKILL');
    expect(screen.queryByRole('button', { name: 'Copy page' })).toBeNull();
    cleanup();

    publishStudioPaths(new Set());
    mountExport('.agents/skills/release-notes/SKILL');
    expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
  });

  test("is offered on a skill's reference file", () => {
    mountExport('.agents/skills/release-notes/references/style');
    expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
  });

  test('offers only Copy as Markdown when the doc has no page to print', async () => {
    mountExport('launch-deck', { printable: false });

    await openExportMenu();

    expect(await screen.findByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Export as PDF' })).toBeNull();
  });
});
