import { act, cleanup, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const MESSAGE = "Couldn't load account details.";
const DESKTOP_DRAG_BAND_PX = 48;

beforeAll(async () => {
  const style = document.createElement('style');
  style.textContent = await commands.buildAppStylesheet();
  document.head.append(style);
  return () => style.remove();
});

afterEach(async () => {
  await act(async () => toast.clearAll());
  await waitForToastRemovals();
  cleanup();
  vi.unstubAllGlobals();
  await new Promise((resolve) => requestAnimationFrame(resolve));
});

function reachable(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return hit !== null && element.contains(hit);
}

function toastAndDialogLayout() {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[data-slot="toast-stack"] > [data-slot="notice-card"], [data-slot$="dialog-content"]',
    ),
  ].map((element) => ({
    rect: JSON.stringify(element.getBoundingClientRect()),
    entering: element.hasAttribute('data-starting-style'),
    animating: element.getAnimations().length > 0,
  }));
}

async function settle(): Promise<void> {
  await vi.waitFor(async () => {
    const before = toastAndDialogLayout();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const after = toastAndDialogLayout();
    expect(after).toEqual(before);
    expect(after.filter((element) => element.entering || element.animating)).toEqual([]);
  });
}

function showPersistentRetryToast() {
  return toast.show({
    title: MESSAGE,
    tone: 'error',
    lifetime: { kind: 'until-cleared' },
    actions: { main: { kind: 'retry', onSelect: () => {} } },
  });
}

function dialogRect(): DOMRect {
  const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
  if (dialog === null) throw new Error('no dialog content rendered');
  return dialog.getBoundingClientRect();
}

function highestToastTop(): number {
  const tops = [
    ...document.querySelectorAll<HTMLElement>(
      '[data-slot="toast-stack"] > [data-slot="notice-card"]',
    ),
  ].map((notice) => notice.getBoundingClientRect().top);
  if (tops.length === 0) throw new Error('no toast rendered');
  return Math.min(...tops);
}

const TALL_NOTICES = ['Draft', 'Plan', 'Outline', 'Decisions'];

function showTallNotices(count: number) {
  for (const name of TALL_NOTICES.slice(0, count)) {
    toast.show({
      title: `Unsent edits to ${name} were saved on this device because the document was changed elsewhere.`,
      tone: 'warning',
      lifetime: { kind: 'until-cleared' },
      actions: {
        main: { kind: 'act', label: `Download recovery copy of ${name}`, onSelect: () => {} },
        others: [
          {
            kind: 'act',
            key: 'discard',
            label: `Discard recovery copy of ${name}`,
            onSelect: () => {},
          },
        ],
      },
    });
  }
}

function noticeCard(name: string): HTMLElement {
  const card = screen
    .getByText(`Unsent edits to ${name} were saved`, { exact: false })
    .closest<HTMLElement>('[data-slot="notice-card"]');
  if (card === null) throw new Error(`no notice card for ${name}`);
  return card;
}

function noticeStack(): HTMLElement {
  const stack = document.querySelector<HTMLElement>('[data-slot="toast-stack"]');
  if (stack === null) throw new Error('no notice stack rendered');
  return stack;
}

function fullyShown(card: HTMLElement): boolean {
  const shown = noticeStack().getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  return (
    card.dataset.tucked === undefined &&
    rect.top >= Math.max(shown.top, 0) - 0.5 &&
    rect.bottom <= Math.min(shown.bottom, window.innerHeight) + 0.5
  );
}

function ReportDialog({
  className,
  open = true,
}: {
  readonly className?: string;
  readonly open?: boolean;
}) {
  return (
    <Dialog open={open}>
      <DialogContent className={className}>
        <DialogHeader>
          <DialogTitle>Report a bug</DialogTitle>
          <DialogDescription>Tell us what went wrong.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="h-[900px]">Details</div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost">Cancel</Button>
          <Button>Send report</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

async function showDialogUnderToast(dialog: ReactElement) {
  renderWithI18n(
    <>
      {dialog}
      <BaseToaster />
    </>,
  );
  const id = await act(async () => showPersistentRetryToast());
  await screen.findByText(MESSAGE);
  await settle();
  return id;
}

test('a phone-width dialog keeps its footer and the toast action reachable while a toast shows', async () => {
  await page.viewport(393, 740);
  await showDialogUnderToast(<ReportDialog />);

  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Try again' }))).toBe(true);
});

test('a phone-width alert dialog keeps its footer reachable while a toast shows', async () => {
  await page.viewport(393, 520);
  await showDialogUnderToast(
    <AlertDialog open>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this brain?</AlertDialogTitle>
          <AlertDialogDescription>Everything in it goes.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogBody>
          <div className="h-[600px]">Pages</div>
        </AlertDialogBody>
        <AlertDialogFooter>
          <Button variant="ghost">Keep it</Button>
          <Button variant="destructive">Delete</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>,
  );

  expect(reachable(screen.getByRole('button', { name: 'Keep it' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Delete' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Try again' }))).toBe(true);
});

test('the dialog takes back the room once the last toast leaves', async () => {
  await page.viewport(393, 740);
  const id = await showDialogUnderToast(<ReportDialog />);
  const fullBottom = window.innerHeight - 16;
  expect(dialogRect().bottom).toBeLessThan(fullBottom - 40);

  act(() => {
    toast.clear(id);
  });
  await vi.waitFor(() => expect(screen.queryByText(MESSAGE)).toBeNull());
  await settle();

  expect(dialogRect().bottom).toBeCloseTo(fullBottom, 0);
});

test('a phone-width dialog with its own height cap stays on screen and ends above the toast', async () => {
  await page.viewport(393, 520);
  await showDialogUnderToast(<ReportDialog className="[--ok-dialog-max-height:85vh]" />);

  const rect = dialogRect();
  expect(rect.top).toBeGreaterThanOrEqual(15.5);
  expect(rect.bottom).toBeLessThanOrEqual(highestToastTop());
  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
});

test('a phone-width dialog stays above two readable toasts and the expanded stack', async () => {
  await page.viewport(393, 740);
  await showDialogUnderToast(<ReportDialog />);
  act(() => {
    toast.show({
      title: "Couldn't send the report.",
      tone: 'error',
      lifetime: { kind: 'until-closed' },
    });
  });
  await screen.findByText("Couldn't send the report.");
  await settle();

  expect(dialogRect().bottom).toBeLessThanOrEqual(highestToastTop());
  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);

  await page.getByRole('heading', { name: 'Report a bug' }).hover();
  await act(async () => {
    toast.show({ title: 'Upload stopped', lifetime: { kind: 'until-closed' } });
    toast.show({ title: 'No connection', lifetime: { kind: 'until-cleared' } });
  });
  const disclosure = await screen.findByRole('button', { name: 'Show earlier notifications' });
  await settle();
  const foldedBottom = dialogRect().bottom;
  expect(foldedBottom).toBeLessThanOrEqual(disclosure.getBoundingClientRect().top);

  await page.getByText('No connection', { exact: true }).hover();
  await screen.findByRole('button', { name: 'Collapse notifications' });
  await settle();
  expect(dialogRect().bottom).toBeLessThan(foldedBottom);
  expect(dialogRect().bottom).toBeLessThanOrEqual(highestToastTop());
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Try again' }))).toBe(true);
});

test('on a phone, tall notices leave a dialog room for its buttons and take their room back when it closes', async () => {
  await page.viewport(393, 740);
  await commands.parkPointerOutsideViewport();
  const view = renderWithI18n(
    <>
      <ReportDialog open={false} />
      <BaseToaster />
    </>,
  );
  await act(async () => showTallNotices(4));
  await screen.findByRole('button', { name: 'Show earlier notifications' });
  await settle();
  const newestThree = ['Plan', 'Outline', 'Decisions'];
  expect(newestThree.map((name) => fullyShown(noticeCard(name)))).toEqual([true, true, true]);

  view.rerender(
    <>
      <ReportDialog />
      <BaseToaster />
    </>,
  );
  await screen.findByRole('dialog', { name: 'Report a bug' });
  await settle();
  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
  expect(
    reachable(screen.getByRole('button', { name: 'Download recovery copy of Decisions' })),
  ).toBe(true);

  await page.getByText('Unsent edits to Decisions', { exact: false }).hover();
  await screen.findByRole('button', { name: 'Collapse notifications' });
  await settle();
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Download recovery copy of Draft' }))).toBe(
    false,
  );
  await userEvent.wheel(page.getByText('Unsent edits to Decisions', { exact: false }), {
    delta: { y: -noticeStack().scrollHeight },
  });
  await expect
    .poll(() => reachable(screen.getByRole('button', { name: 'Download recovery copy of Draft' })))
    .toBe(true);

  view.rerender(
    <>
      <ReportDialog open={false} />
      <BaseToaster />
    </>,
  );
  await commands.parkPointerOutsideViewport();
  await screen.findByRole('button', { name: 'Show earlier notifications' });
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Report a bug' })).toBeNull());
  await settle();
  expect(newestThree.map((name) => fullyShown(noticeCard(name)))).toEqual([true, true, true]);
});

test('on the smallest phone, a dialog keeps its buttons beside two tall notices', async () => {
  await page.viewport(320, 480);
  await commands.parkPointerOutsideViewport();
  renderWithI18n(
    <>
      <ReportDialog />
      <BaseToaster />
    </>,
  );
  await act(async () => showTallNotices(2));
  await screen.findByText('Unsent edits to Plan were saved', { exact: false });
  await settle();

  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Download recovery copy of Plan' }))).toBe(
    true,
  );
});

test('just wider than a phone, an open dialog leaves three tall notices readable at rest', async () => {
  await page.viewport(601, 700);
  await commands.parkPointerOutsideViewport();
  renderWithI18n(
    <>
      <ReportDialog />
      <BaseToaster />
    </>,
  );
  await screen.findByRole('dialog', { name: 'Report a bug' });
  await act(async () => showTallNotices(3));
  await screen.findByText('Unsent edits to Outline were saved', { exact: false });
  await settle();

  expect(['Draft', 'Plan', 'Outline'].map((name) => fullyShown(noticeCard(name)))).toEqual([
    true,
    true,
    true,
  ]);
});

test('a wide screen leaves the dialog centred while a toast shows', async () => {
  await page.viewport(1280, 800);
  await showDialogUnderToast(<ReportDialog />);

  expect(dialogRect().bottom).toBeCloseTo(window.innerHeight - 16, 0);
  expect(reachable(screen.getByRole('button', { name: 'Try again' }))).toBe(true);
});

test('on a narrow desktop window the dialog fits between the drag band and the toasts', async () => {
  vi.stubGlobal('okDesktop', {});
  await page.viewport(560, 700);
  await showDialogUnderToast(<ReportDialog />);

  const rect = dialogRect();
  expect(rect.top).toBeGreaterThanOrEqual(DESKTOP_DRAG_BAND_PX - 0.5);
  expect(rect.bottom).toBeLessThanOrEqual(highestToastTop());
  expect(reachable(screen.getByRole('button', { name: 'Cancel' }))).toBe(true);
  expect(reachable(screen.getByRole('button', { name: 'Send report' }))).toBe(true);
});

test('on the desktop host a dialog keeps clear of the drag band, and a caller height cap still wins', async () => {
  vi.stubGlobal('okDesktop', {});
  await page.viewport(1280, 800);
  renderWithI18n(<ReportDialog />);
  await settle();
  expect(dialogRect().top).toBeGreaterThanOrEqual(DESKTOP_DRAG_BAND_PX - 0.5);
  cleanup();

  renderWithI18n(<ReportDialog className="[--ok-dialog-max-height:20rem]" />);
  await settle();
  expect(dialogRect().height).toBeLessThanOrEqual(320);
});
