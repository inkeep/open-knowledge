import type { OkBugReportListRow, OkBugReportSendResult } from '@inkeep/openknowledge-core';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  type BugReportSendManager,
  createBugReportSendManager,
} from '@/lib/bug-report-send-manager';
import { i18n } from '@/lib/i18n';
import { installBugReportSendToasts } from '@/lib/install-bug-report-send-toasts';
import { toast } from '@/lib/toast';

const OPERATION_ID = '2026-07-10T00-00-00-bugreport.zip';
const ZIP_PATH = `/Users/tester/.openknowledge/bug-reports/${OPERATION_ID}`;
const REFERENCE = 'OK-1234-ABCD';
const MAILTO = 'mailto:support@openknowledge.com?subject=Bug%20report';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

const ROW: OkBugReportListRow = {
  id: OPERATION_ID,
  createdAt: '2026-07-10T00:00:00.000Z',
  bundleLevel: 'standard',
  state: 'generated',
  zipBytes: 7130316,
  zipDeleted: false,
  zipExists: true,
  systemWide: false,
  projectSlug: 'demo-project',
  attemptsCount: 0,
  zipPath: ZIP_PATH,
  retryable: true,
  degraded: false,
};

const FAILED: OkBugReportSendResult = {
  ok: false,
  reason: 'send-failed',
  fallback: { mailtoUrl: MAILTO },
};
const EMAIL_DRAFT: OkBugReportSendResult = {
  ok: false,
  reason: 'email-draft',
  fallback: { mailtoUrl: MAILTO },
};
const IN_FLIGHT: OkBugReportSendResult = {
  ok: false,
  reason: 'send-in-flight',
  fallback: { mailtoUrl: MAILTO },
};

let teardown: (() => void) | undefined;
let pendingSends: Array<(result: OkBugReportSendResult) => void> = [];

afterEach(async () => {
  teardown?.();
  teardown = undefined;
  const stragglers = pendingSends;
  pendingSends = [];
  for (const resolve of stragglers) resolve(FAILED);
  act(() => {
    toast.clearAll();
  });
  cleanup();
  vi.restoreAllMocks();
});

function mountToasts(send: () => Promise<OkBugReportSendResult>) {
  const opened: string[] = [];
  const revealed: string[] = [];
  const manager = createBugReportSendManager(() => ({ send }));
  teardown = installBugReportSendToasts({
    manager,
    bridge: {
      platform: 'darwin',
      shell: {
        openExternal: async (url: string) => {
          opened.push(url);
        },
        showItemInFolder: async (zipPath: string) => {
          revealed.push(zipPath);
        },
      },
    } as never,
  });
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
      <div data-testid="elsewhere" className="fixed top-0 left-0 size-8" />
    </I18nProvider>,
  );
  return { manager, opened, revealed };
}

function pendingSend(): Promise<OkBugReportSendResult> {
  return new Promise((resolve) => {
    pendingSends.push(resolve);
  });
}

async function startSend(manager: BugReportSendManager) {
  act(() => {
    manager.startBugReportSend({ kind: 'history-row', row: ROW });
  });
}

async function settleWith(result: OkBugReportSendResult) {
  const resolve = pendingSends.shift();
  if (resolve === undefined) throw new Error('no send is in flight');
  await act(async () => {
    resolve(result);
  });
}

async function shownToast(title: string): Promise<HTMLElement> {
  const card = page.getByRole('dialog', { name: title, exact: true });
  await expect.element(card).toBeVisible();
  const shown = card.element();
  expect(shown).toHaveAttribute('data-slot', 'notice-card');
  if (!(shown instanceof HTMLElement)) throw new Error(`"${title}" is not a toast card`);
  return shown;
}

async function mountSettled(result: OkBugReportSendResult) {
  const mounted = mountToasts(pendingSend);
  await startSend(mounted.manager);
  await settleWith(result);
  return mounted;
}

describe('the bug report toast follows the typed toast styling', () => {
  const outcomes: ReadonlyArray<
    readonly [label: string, result: OkBugReportSendResult | null, title: string, type: string]
  > = [
    ['sending', null, 'Sending report', 'info'],
    ['sent', { ok: true, reference: REFERENCE }, 'Thanks for the report!', 'success'],
    ['email-draft', EMAIL_DRAFT, 'Send your report by email', 'info'],
    ['failed', FAILED, "Couldn't send the report", 'error'],
    ['already-sending', IN_FLIGHT, 'Already sending this report', 'info'],
  ];

  test.each(outcomes)(
    'the %s toast uses the shared notice surface and keeps its close button',
    async (_label, result, title, type) => {
      const { manager } = mountToasts(pendingSend);
      await startSend(manager);
      if (result !== null) await settleWith(result);

      const shown = await shownToast(title);

      expect(shown.dataset.type).toBe(type);
      act(() => {
        toast.show({ title: 'A typed toast', tone: 'info', lifetime: { kind: 'until-closed' } });
      });
      const typed = await shownToast('A typed toast');
      expect(getComputedStyle(shown).backgroundColor).toBe(getComputedStyle(typed).backgroundColor);
      expect(shown.offsetWidth).toBe(typed.offsetWidth);
      expect(within(shown).getByRole('button', { name: 'Close toast' })).toBeTruthy();
    },
  );

  test('closing the in-flight toast leaves the send running and its outcome still appears', async () => {
    const { manager } = mountToasts(pendingSend);
    await startSend(manager);

    await userEvent.click(
      within(await shownToast('Sending report')).getByRole('button', { name: 'Close toast' }),
    );
    await waitFor(() => expect(screen.queryByText('Sending report')).toBeNull());
    expect(manager.get(OPERATION_ID)?.status).toBe('sending');

    await settleWith({ ok: true, reference: REFERENCE });

    expect(await screen.findByText(REFERENCE)).toBeTruthy();
  });

  test('retrying a send the reporter closed mid-flight shows its toast again', async () => {
    const { manager } = mountToasts(pendingSend);
    await startSend(manager);
    await userEvent.click(
      within(await shownToast('Sending report')).getByRole('button', { name: 'Close toast' }),
    );
    await waitFor(() => expect(screen.queryByText('Sending report')).toBeNull());

    await startSend(manager);

    expect(await screen.findByText('Sending report')).toBeTruthy();
    expect(pendingSends).toHaveLength(1);
  });
});

describe('while the send is in flight', () => {
  test('shows the bundle size over a bar spanning the toast that announces no percentage', async () => {
    const { manager } = mountToasts(pendingSend);
    await startSend(manager);
    const shown = await shownToast('Sending report');

    expect(within(shown).getByText('6.8 MB total')).toBeTruthy();
    const bar = within(shown).getByRole('progressbar', { name: 'Sending report' });
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.hasAttribute('data-indeterminate')).toBe(true);
    const box = getComputedStyle(shown);
    const textEnd =
      shown.getBoundingClientRect().right -
      Number.parseFloat(box.borderRightWidth) -
      Number.parseFloat(box.paddingRight);
    expect(bar.getBoundingClientRect().right).toBeCloseTo(textEnd, 0);
  });

  test('swaps to the outcome in the same toast', async () => {
    await commands.parkPointerOutsideViewport();
    window.focus();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { manager } = mountToasts(pendingSend);
    await startSend(manager);
    const sending = await shownToast('Sending report');
    expect(sending.querySelector('[data-slot="notice-icon"] svg')).toBeInTheDocument();
    expect(
      within(sending).getByRole('progressbar', { name: 'Sending report' }),
    ).toBeInTheDocument();
    expect(document.hasFocus()).toBe(true);
    expect(document.visibilityState).toBe('visible');

    await settleWith({ ok: true, reference: REFERENCE });

    expect(await shownToast('Thanks for the report!')).toBe(sending);
    expect(screen.queryByText('Sending report')).toBeNull();
    expect(within(sending).queryByRole('progressbar')).toBeNull();
    expect(shownNotices().map(({ title }) => title)).toEqual(['Thanks for the report!']);
    await expectToastExpiresIn(page.getByRole('dialog', { name: 'Thanks for the report!' }), 8000);
  });
});

describe('when the send succeeds', () => {
  test('the copy reference button shows without pointing at it, and no reveal is offered', async () => {
    await mountSettled({ ok: true, reference: REFERENCE });
    const shown = await shownToast('Thanks for the report!');
    await userEvent.hover(screen.getByTestId('elsewhere'));

    const copy = within(shown).getByRole('button', { name: 'Copy reference' });
    const box = copy.getBoundingClientRect();
    expect(box.width).toBeGreaterThan(1);
    expect(box.height).toBeGreaterThan(1);
    await vi.waitFor(() => expect(shownOpacity(copy)).toBe(1));
    expect(within(copy).getByText('Copy reference', { exact: true })).toBeVisible();
    expect(within(shown).queryByRole('button', { name: 'Reveal in Finder' })).toBeNull();
  });

  test('Copy reference is keyboard reachable at 320px and copies only the reference', async ({
    onTestFinished,
  }) => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const [width, height] = [innerWidth, innerHeight];
    onTestFinished(() => page.viewport(width, height));
    await page.viewport(320, 480);
    await commands.parkPointerOutsideViewport();
    await mountSettled({ ok: true, reference: REFERENCE });
    const shown = await shownToast('Thanks for the report!');
    const tray = page.getByRole('region', { name: 'Notifications', exact: true });
    const card = tray.getByRole('dialog', { name: 'Thanks for the report!', exact: true });
    const close = card.getByRole('button', { name: 'Close toast', exact: true });
    const copyReference = card.getByRole('button', { name: 'Copy reference', exact: true });
    await expect.element(copyReference).toBeVisible();
    expect(innerWidth).toBe(320);

    await userEvent.keyboard('{F6}');
    await expect.element(tray).toHaveFocus();
    await userEvent.tab();
    await expect.element(card).toHaveFocus();
    await userEvent.tab();
    await expect.element(close).toHaveFocus();
    await userEvent.tab();
    await expect.element(copyReference).toHaveFocus();
    const referenceButton = within(shown).getByRole('button', {
      name: 'Copy reference',
    });
    const referenceControls = referenceButton.parentElement;
    if (!referenceControls) throw new Error('Missing report reference controls');
    await userEvent.keyboard('{Enter}');

    const referenceStatus = within(referenceControls).getByRole('status');
    await waitFor(() => expect(referenceStatus.textContent).toBe('Copied'));
    expect(within(referenceButton).getByText('Copy reference', { exact: true })).toBeVisible();
    expect(referenceStatus.getBoundingClientRect().height).toBeGreaterThan(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(REFERENCE);
    expect(copyReference.element()).toBe(referenceButton);
    expect(card.element()).toBe(shown);
  });

  test('a refused copy selects the reference and says in the toast how to copy it by hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    await mountSettled({ ok: true, reference: REFERENCE });
    const shown = await shownToast('Thanks for the report!');

    const copyReference = page
      .elementLocator(shown)
      .getByRole('button', { name: 'Copy reference', exact: true });
    await copyReference.click();

    await vi.waitFor(() =>
      expect(screen.getAllByRole('status').map((status) => status.textContent)).toContainEqual(
        expect.stringMatching(MANUAL_COPY_INSTRUCTION),
      ),
    );
    expect(window.getSelection()?.toString()).toBe(REFERENCE);
    await vi.waitFor(() => expect(shownInstruction(shown)).toBeDefined());
    const referenceButton = within(shown).getByRole('button', {
      name: 'Copy reference',
    });
    expect(within(referenceButton).getByText('Copy reference', { exact: true })).toBeVisible();
  });
});

describe('when the send resolves to an email draft', () => {
  test('opens the draft and reveals the bundle, claiming no upload', async () => {
    const { opened, revealed } = await mountSettled(EMAIL_DRAFT);
    const shown = await shownToast('Send your report by email');
    const email = within(shown).getByRole('button', { name: 'Open email draft' });
    const reveal = within(shown).getByRole('button', { name: 'Reveal in Finder' });

    expect(within(shown).getByText(/Nothing was uploaded/)).toBeTruthy();
    expect(within(shown).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(email.querySelector('svg.lucide-arrow-up-right')).toHaveAttribute('aria-hidden', 'true');
    expect(reveal.querySelector('svg.lucide-arrow-up-right')).toHaveAttribute(
      'aria-hidden',
      'true',
    );

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    expect(shown).toHaveAccessibleName('Envía tu informe por correo');
    expect(shown).toHaveAccessibleDescription(
      'No se subió nada. El informe permanece en este equipo hasta que nos lo envíes por correo.',
    );
    expect(email).toHaveAccessibleName('Abrir el borrador de correo');
    expect(reveal).toHaveAccessibleName('Mostrar en el Finder');

    await userEvent.click(email);
    await userEvent.click(reveal);

    await waitFor(() => expect(opened).toEqual([MAILTO]));
    expect(revealed).toEqual([ZIP_PATH]);
  });
});

describe('when the send fails', () => {
  test('offers the draft and the bundle, and Try again sends again in the same toast', async () => {
    const { manager, opened, revealed } = await mountSettled(FAILED);
    const shown = await shownToast("Couldn't send the report");
    const retry = within(shown).getByRole('button', { name: 'Try again' });

    await userEvent.click(within(shown).getByRole('button', { name: 'Open email draft' }));
    await userEvent.click(within(shown).getByRole('button', { name: 'Reveal in Finder' }));
    await waitFor(() => expect(opened).toEqual([MAILTO]));
    expect(revealed).toEqual([ZIP_PATH]);

    expect(retry.querySelector('svg.lucide-rotate-cw')).toHaveAttribute('aria-hidden', 'true');
    await userEvent.click(retry);

    expect(manager.get(OPERATION_ID)?.status).toBe('sending');
    expect(await shownToast('Sending report')).toBe(shown);
    expect(within(shown).queryByRole('button', { name: 'Open email draft' })).toBeNull();
    expect(within(shown).queryByRole('button', { name: 'Reveal in Finder' })).toBeNull();
    expect(within(shown).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(
      within(shown).queryByText('Your report is saved on this computer, so nothing was lost.'),
    ).toBeNull();
    expect(pendingSends).toHaveLength(1);
    expect(shownNotices()).toHaveLength(1);
  });

  test('omits the draft action when the transport never produced one', async () => {
    const { manager } = mountToasts(() => {
      throw new Error('bridge exploded');
    });
    await startSend(manager);
    const shown = await shownToast("Couldn't send the report");

    expect(within(shown).queryByRole('button', { name: 'Open email draft' })).toBeNull();
    expect(within(shown).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('when the report is already being sent elsewhere', () => {
  test('reads as in progress and offers no draft for a live report', async () => {
    await mountSettled(IN_FLIGHT);
    const shown = await shownToast('Already sending this report');

    expect(screen.queryByText("Couldn't send the report")).toBeNull();
    expect(within(shown).queryByRole('button', { name: 'Open email draft' })).toBeNull();
    expect(within(shown).queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

function shownOpacity(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

function shownInstruction(container: Element): Element | undefined {
  return Array.from(container.querySelectorAll('*')).find(
    (element) =>
      MANUAL_COPY_INSTRUCTION.test(element.textContent ?? '') &&
      element.getBoundingClientRect().height > 1 &&
      shownOpacity(element) === 1,
  );
}
