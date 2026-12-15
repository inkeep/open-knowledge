import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { showBackgroundProcessMessage } from '@/cloud-web/desktop-window/background-process-message';
import { dynamicActivate } from '@/lib/activate-locale';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { docPathFromHash, hashFromDocPath, navigateToHash } from '@/lib/doc-hash';
import { openExternalUrl } from '@/lib/external-link';
import { toast, toastId } from '@/lib/toast';
import { applyTheme, THEMES } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { Button } from './ui/base-button';
import { BaseToaster } from './ui/base-toast';
import { expectToastExpiresIn } from './ui/base-toast.test-helper';
import { expectNoticeSurvivesSwipes } from './ui/toast-swipe.test-helper';

test.for(THEMES)(
  'the hovered secondary action stays readable in the default %s theme',
  async (theme, { annotate, onTestFinished }) => {
    const originalTheme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    onTestFinished(() => applyTheme(originalTheme));
    applyTheme(theme);
    await act(async () => {
      renderWithI18n(<BaseToaster />);
      showBackgroundProcessMessage();
    });
    const action = page
      .getByRole('dialog', { name: "OpenKnowledge can't open a brain on this computer right now." })
      .getByRole('button', { name: 'Report a problem' });
    expect(action.element()).toHaveAttribute('data-variant', 'ghost');
    expect(matchMedia('(hover: hover)').matches).toBe(true);
    await action.hover();
    await settleAnimations();
    expect(action.element().matches(':hover')).toBe(true);
    const label = action.getByText('Report a problem', { exact: true });
    const { ratio } = textMeasurement(label.element());
    await annotate(String(ratio), 'hovered label contrast');
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  },
);

test('a retry can replace its own notice without closing the replacement or counting as a dismissal', async () => {
  const id = toastId('upload');
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({
      id,
      title: 'Upload interrupted',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
      actions: {
        main: {
          kind: 'retry',
          onSelect: () =>
            toast.show({ id, title: 'Uploading again', lifetime: { kind: 'loading' } }),
        },
      },
    });
  });
  const retry = page.getByRole('button', { name: 'Try again' });
  expect(retry.elements()).toHaveLength(1);
  await retry.click();
  const replacement = page.getByRole('dialog', { name: 'Uploading again' });
  expect(replacement.elements()).toHaveLength(1);
  expect(replacement.element()).not.toHaveAttribute('data-ending-style');
  expect(dismissed).not.toHaveBeenCalled();
});

test('a finite notice calls its expiry effect once and leaves user dismissal alone', async ({
  onTestFinished,
}) => {
  await commands.parkPointerOutsideViewport();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const expired = vi.fn();
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(
      <>
        <Button>Reports</Button>
        <BaseToaster />
      </>,
    );
  });
  page.getByRole('button', { name: 'Reports' }).element().focus();
  await act(async () => {
    toast.show({ title: 'Uploading', lifetime: { kind: 'loading' } });
    toast.show({
      title: 'Report sent',
      lifetime: { kind: 'timed', ms: 8000 },
      onDismiss: dismissed,
      onExpire: expired,
    });
  });
  const card = page.getByRole('dialog', { name: 'Report sent' });
  const uploading = page.getByRole('dialog', { name: 'Uploading' });
  expect(uploading.element()).toBeVisible();
  expect(card.element()).toBeVisible();
  expect({
    focused: document.hasFocus(),
    visible: !document.hidden,
    reading: card.element().hasAttribute('data-expanded'),
  }).toEqual({ focused: true, visible: true, reading: false });
  await expectToastExpiresIn(card, 8000);
  expect(uploading.element()).not.toHaveAttribute('data-ending-style');
  expect(expired).toHaveBeenCalledTimes(1);
  expect(dismissed).not.toHaveBeenCalled();
});

test('only closable notices expose Close, including a sending notice with a spinner', async () => {
  const dismissed = vi.fn();
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({ title: 'Connecting', lifetime: { kind: 'until-cleared' } });
    toast.show({ title: 'Uploading', lifetime: { kind: 'loading' } });
    toast.show({
      title: 'Sending report',
      leading: 'spinner',
      tone: 'info',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
    });
  });
  const sending = page.getByRole('dialog', { name: 'Sending report' });
  const close = sending.getByRole('button', { name: 'Close toast' });
  expect(close.element()).toBeVisible();
  expect(sending.getByRole('status', { name: 'Loading' }).elements()).toHaveLength(1);
  for (const name of ['Connecting', 'Uploading']) {
    const protectedCard = page.getByRole('dialog', { name });
    expect(protectedCard.element()).toBeVisible();
    expect(protectedCard.getByRole('button', { name: 'Close toast' }).elements()).toHaveLength(0);
  }
  await close.click();
  await expect.element(sending).not.toBeInTheDocument();
  expect(dismissed).toHaveBeenCalledTimes(1);
  expect(page.getByRole('dialog').elements()).toHaveLength(2);
  const card = screen.getByRole('dialog', { name: 'Uploading' });
  const uploading = page.elementLocator(card);
  await expect.element(uploading.getByRole('status', { name: 'Loading' })).toBeVisible();
  card.focus();
  await expect.element(uploading).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  expect(uploading.element()).not.toHaveAttribute('data-ending-style');
  await expectNoticeSurvivesSwipes(card);
});

test.for([
  {
    locale: 'en',
    direction: 'ltr',
    close: 'Close toast',
    title: 'A report is ready',
    undo: 'Undo',
    owned: 'Show details',
    main: 'Open the document containing the complete recovery report for this workspace',
  },
  {
    locale: 'ar',
    direction: 'rtl',
    close: 'إغلاق الإشعار',
    title: 'التقرير جاهز',
    undo: 'تراجع',
    owned: 'عرض التفاصيل',
    main: 'فتح المستند الذي يتضمن تقرير الاسترداد الكامل لجميع الملفات الموجودة في مساحة العمل هذه',
  },
] as const)(
  'the $locale card keeps its body and wrapped actions readable and reaches its main action last by Tab',
  async (row, { onTestFinished }) => {
    const root = document.documentElement;
    const originalDir = root.dir;
    const url = location.href;
    const state = history.state;
    const size = [innerWidth, innerHeight] as const;
    onTestFinished(async () => {
      history.replaceState(state, '', url);
      root.dir = originalDir;
      await dynamicActivate('en');
      await page.viewport(...size);
    });
    await page.viewport(320, 800);
    await dynamicActivate(row.locale);
    root.dir = row.direction;
    await commands.parkPointerOutsideViewport();
    const selected: HTMLElement[] = [];
    let detailsOpened = false;
    await act(async () => {
      renderWithI18n(<BaseToaster />);
      toast.show({
        title: row.title,
        tone: 'success',
        lifetime: { kind: 'until-closed' },
        description: (
          <>
            <p>Recovered files</p>
            <ul>
              <li>draft.md</li>
            </ul>
          </>
        ),
        actions: {
          others: [
            {
              key: 'details',
              kind: 'owned',
              control: (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    detailsOpened = true;
                  }}
                >
                  {row.owned}
                </Button>
              ),
            },
            {
              key: 'undo',
              kind: 'act',
              label: row.undo,
              onSelect: (invoker) => selected.push(invoker),
              completion: 'keep',
            },
          ],
          main: {
            kind: 'page',
            label: row.main,
            onSelect: () =>
              navigateToHash(hashFromDocPath(storedDocumentPath('reports/recovery.md'))),
          },
        },
      });
    });
    const card = page.getByRole('dialog', { name: row.title });
    const close = card.getByRole('button', { name: row.close });
    const item = card.getByRole('listitem').element();
    expect(item).toHaveTextContent('draft.md');
    expect(item.closest('p')).toBeNull();
    expect(card.element()).toHaveAccessibleDescription('Recovered files draft.md');
    const main = card.getByRole('button', { name: row.main });
    const undo = card.getByRole('button', { name: row.undo });
    const owned = card.getByRole('button', { name: row.owned });
    await document.fonts.ready;
    const labelRange = document.createRange();
    labelRange.selectNodeContents(main.getByText(row.main, { exact: true }).element());
    expect(labelRange.getClientRects().length).toBeGreaterThan(1);
    const button = main.element().getBoundingClientRect();
    const frame = card.element().getBoundingClientRect();
    expect(frame.left).toBeGreaterThanOrEqual(0);
    expect(frame.right).toBeLessThanOrEqual(innerWidth);
    expect(button.left).toBeGreaterThanOrEqual(frame.left);
    expect(button.right).toBeLessThanOrEqual(frame.right);
    expect(main.element().scrollHeight).toBeLessThanOrEqual(main.element().clientHeight);
    expect(button.top).toBeGreaterThanOrEqual(item.getBoundingClientRect().bottom);
    const inner = getComputedStyle(card.element());
    const end = row.direction === 'ltr' ? frame.right - button.right : button.left - frame.left;
    expect(end).toBeCloseTo(
      parseFloat(inner.paddingInlineEnd) + parseFloat(inner.borderInlineEndWidth),
    );
    expect(card.element().matches(':hover, :focus-within')).toBe(false);
    expect(close.element()).toBeVisible();
    close.element().focus();
    await userEvent.tab();
    expect(owned.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(detailsOpened).toBe(true);
    expect(owned.element()).toHaveFocus();
    await userEvent.tab();
    expect(undo.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(selected).toEqual([undo.element()]);
    expect(card.element()).toBeVisible();
    await userEvent.tab();
    expect(main.element()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(docPathFromHash(location.hash)).toBe('reports/recovery.md');
    await expect.element(card).not.toBeInTheDocument();
  },
);

test('a specific retry stays focused while busy and the native mail action keeps the report', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { openExternal: () => {} },
  });
  const id = toastId('report');
  let attempts = 0;
  function show(busy: boolean) {
    toast.show({
      id,
      title: 'Unsent report',
      lifetime: { kind: 'until-closed' },
      actions: {
        main: {
          kind: 'retry',
          label: 'Send report again',
          busy,
          onSelect: () => {
            attempts++;
            show(true);
          },
        },
        others: [
          {
            key: 'email',
            kind: 'leave-app',
            label: 'Email report',
            onSelect: () => openExternalUrl('mailto:reports@example.test'),
            completion: 'keep',
          },
        ],
      },
    });
  }
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    show(false);
  });
  const card = page.getByRole('dialog', { name: 'Unsent report' });
  const retry = card.getByRole('button', { name: 'Send report again' });
  await card.getByRole('button', { name: 'Email report' }).click();
  expect(bridge.requests.openExternal).toEqual(['mailto:reports@example.test']);
  await retry.click();
  expect(attempts).toBe(1);
  expect(retry.element()).toHaveFocus();
  expect(retry.element()).toHaveAttribute('aria-busy', 'true');
  await userEvent.keyboard('{Enter}{Space}');
  expect(attempts).toBe(1);
  expect(card.element()).toBeVisible();
});
