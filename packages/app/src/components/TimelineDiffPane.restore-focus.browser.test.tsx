import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { DocPanelToggle } from '@/components/DocPanelToggle';
import { TimelineDiffPane } from '@/components/TimelineDiffPane';
import { TimelineContent } from '@/components/TimelinePanel';
import {
  createRollbackHarness,
  type RollbackHarness,
  restoreRefusal,
} from '@/components/timeline-fixtures.test-helper';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import {
  closeTimelineDiff,
  getTimelineDiffSnapshot,
  useTimelineDiffView,
} from '@/lib/timeline-diff-store';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let rollback: RollbackHarness;

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

function Timeline() {
  const view = useTimelineDiffView();
  const [collapsed, setCollapsed] = useState(false);
  const [tab, setTab] = useState<'timeline' | 'comments'>('timeline');
  const [paneMounted, setPaneMounted] = useState(true);
  const togglePanel = () => setCollapsed((current) => !current);
  return (
    <>
      <DocPanelToggle isPanelCollapsed={collapsed} onTogglePanel={togglePanel} />
      <Button variant="ghost" size="sm" onClick={() => setPaneMounted(false)}>
        Switch document
      </Button>
      <div inert={collapsed}>
        <Button variant="ghost" size="sm" onClick={() => setTab('comments')}>
          Comments
        </Button>
        {tab === 'timeline' ? (
          <TimelineContent documentPath="notes.md" onScreen={!collapsed} />
        ) : null}
      </div>
      <div className="relative h-64">
        {view === null || !paneMounted ? null : <TimelineDiffPane view={view} />}
      </div>
    </>
  );
}

function renderTimeline() {
  renderWithI18n(
    <TooltipProvider>
      <div className="h-[32rem]">
        <Timeline />
      </div>
    </TooltipProvider>,
  );
}

async function openDiff(index: number) {
  renderTimeline();
  const rows = await screen.findAllByTestId('timeline-entry-open');
  await userEvent.click(rows[index]);
  return screen.findByTestId('timeline-diff-restore');
}

beforeEach(() => {
  rollback = createRollbackHarness();
  vi.stubGlobal('fetch', rollback.answer);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  cleanup();
  closeTimelineDiff();
  rollback.resolve(new Response(null, { status: 499 }));
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

describe('page Timeline restore controls for each brain role', () => {
  test.each([
    { role: 'viewer', restores: 0 },
    { role: 'editor', restores: 1 },
  ] as const)(
    'a Brain $role opening a past version sees $restores Restore buttons',
    async ({ role, restores }) => {
      setBrowserBrainId('11111111-2222-4333-8444-555555555555');
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      publishListedDocuments(['notes.md']);
      renderTimeline();
      const rows = await screen.findAllByTestId('timeline-entry-open');
      expect(screen.queryAllByRole('button', { name: 'Restore to this point' })).toHaveLength(
        restores * rows.length,
      );

      await userEvent.click(rows[0]);

      const pane = await screen.findByTestId('timeline-diff-pane');
      expect(within(pane).queryAllByRole('button', { name: /^Restore/ })).toHaveLength(restores);
    },
  );
});

describe('page Timeline diff restore keyboard focus', () => {
  for (const index of [0, 1]) {
    test(`the ${index === 0 ? 'direct' : 'confirmed'} restore retains focus, ignores duplicates and permits retry`, async () => {
      const restore = await openDiff(index);
      let confirm = restore;
      if (index === 1) {
        await userEvent.click(restore);
        confirm = within(await screen.findByRole('dialog')).getByTestId(
          'timeline-diff-restore-confirm',
        );
      }
      confirm.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(1));
      expect(document.activeElement).toBe(confirm);
      await userEvent.keyboard('{Enter} ');
      expect(rollback.requests()).toBe(1);

      rollback.resolve(restoreRefusal('document-not-open'));
      await waitFor(() => expect(confirm.querySelector('[role="status"]')).toBeNull());
      expect(document.activeElement).toBe(confirm);
      rollback.rearm();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(2));
      rollback.resolve(Response.json({ success: true }));
      await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getAllByTestId('timeline-entry-open')[index]),
      );
    });

    test(`the ${index === 0 ? 'direct' : 'confirmed'} restore with the panel hidden lands on the panel toggle`, async () => {
      const restore = await openDiff(index);
      const toggle = document.querySelector<HTMLElement>('[data-doc-panel-toggle]');
      if (toggle === null) throw new Error('the panel toggle is missing');
      await userEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.getAllByTestId('timeline-entry-open')[index].closest('[inert]')).not.toBeNull();
      let confirm = restore;
      if (index === 1) {
        await userEvent.click(restore);
        confirm = within(await screen.findByRole('dialog')).getByTestId(
          'timeline-diff-restore-confirm',
        );
      }
      confirm.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(1));
      rollback.resolve(Response.json({ success: true }));

      await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(toggle));
    });

    test(`the ${index === 0 ? 'direct' : 'confirmed'} restore after switching to another panel tab lands on the panel toggle`, async () => {
      const restore = await openDiff(index);
      const toggle = document.querySelector<HTMLElement>('[data-doc-panel-toggle]');
      if (toggle === null) throw new Error('the panel toggle is missing');
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      screen.getByRole('button', { name: 'Comments' }).click();
      await waitFor(() => expect(screen.queryByTestId('timeline-entry-open')).toBeNull());
      expect(screen.getByTestId('timeline-diff-pane')).toBeTruthy();
      expect(document.activeElement).toBe(document.body);
      let confirm = restore;
      if (index === 1) {
        await userEvent.click(restore);
        confirm = within(await screen.findByRole('dialog')).getByTestId(
          'timeline-diff-restore-confirm',
        );
      }
      confirm.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(1));
      rollback.resolve(Response.json({ success: true }));

      await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(toggle));
    });
  }

  test('a row Restore success that closes another row’s diff keeps focus on that Restore', async () => {
    renderTimeline();
    const rows = await screen.findAllByTestId('timeline-entry-open');
    await userEvent.click(rows[1]);
    await screen.findByTestId('timeline-diff-pane');
    const [restore] = screen.getAllByTestId('timeline-entry-restore');
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    rollback.resolve(Response.json({ success: true }));

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    await waitFor(() => expect(restore.querySelector('[role="status"]')).toBeNull());
    expect(document.activeElement).toBe(restore);
  });

  test('a pane that unmounts while its diff stays open leaves focus on the body', async () => {
    await openDiff(0);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    expect(document.activeElement).toBe(document.body);

    screen.getByRole('button', { name: 'Switch document' }).click();

    await waitFor(() => expect(screen.queryByTestId('timeline-diff-pane')).toBeNull());
    expect(getTimelineDiffSnapshot()).not.toBeNull();
    expect(screen.getAllByTestId('timeline-entry-open')).toHaveLength(2);
    expect(document.activeElement).toBe(document.body);
  });

  test('an unreadable-version refusal returns dialog focus to the surviving close control', async () => {
    const restore = await openDiff(1);
    await userEvent.click(restore);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByTestId('timeline-diff-restore-confirm'));
    await waitFor(() => expect(rollback.requests()).toBe(1));

    rollback.resolve(restoreRefusal('version-unreadable'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(restore.isConnected).toBe(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('timeline-diff-close')),
    );
  });
});
