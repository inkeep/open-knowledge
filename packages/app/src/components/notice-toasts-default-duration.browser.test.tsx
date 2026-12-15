import { act, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { showLocaleLoadFailureNotice } from '@/lib/locale-load-failure-notice';
import { showTabSessionRestoreRecoveryNotice } from '@/lib/tab-session-restore-recovery-notice';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { WarmContentFallback } from './WarmContentFallback';

const LONGER_THAN_A_TOAST_MS = 10_000;

afterEach(() => {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  vi.useRealTimers();
});

function shownToast(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((shown) => shown.textContent?.includes(text));
}

async function renderToaster(children?: ReactNode) {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  return renderWithI18n(
    <>
      <BaseToaster />
      {children}
    </>,
  );
}

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function expectClosesOnItsOwn(text: string): Promise<void> {
  await vi.waitFor(() => expect(shownToast(text)).toBeDefined());
  expect(shownToast(text)?.querySelector('button[aria-label="Close toast"]')).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(LONGER_THAN_A_TOAST_MS));
  await vi.waitFor(() => expect(shownToast(text)).toBeUndefined());
}

describe('notices that report what just happened close on their own', () => {
  test('a document that could not be restored at startup', async () => {
    await renderToaster();
    act(() => showTabSessionRestoreRecoveryNotice());

    await expectClosesOnItsOwn("Your last open document couldn't be restored.");
  });

  test('a language that could not be loaded, which still offers Reload while shown', async () => {
    const reload = vi.fn();
    await renderToaster();
    act(() => showLocaleLoadFailureNotice({ locale: 'es', reload }));

    await vi.waitFor(() => expect(shownToast("Couldn't switch to Spanish.")).toBeDefined());
    expect(shownToast("Couldn't switch to Spanish.")?.textContent).toContain('Reload');
    await expectClosesOnItsOwn("Couldn't switch to Spanish.");
  });

  test('typing refused while a document was still loading, warned once', async () => {
    const refused = "Some typing wasn't entered because the document was still loading.";
    await renderToaster(<WarmContentFallback html="<p>hello</p>" isActive />);
    await userEvent.keyboard('x');
    const first = await vi.waitFor(() => {
      const shown = shownToast(refused);
      expect(shown).toBeDefined();
      return shown as HTMLElement;
    });
    await expectClosesOnItsOwn(refused);
    await vi.waitFor(() => expect(first.isConnected).toBe(false));
    await nextFrames();

    await userEvent.keyboard('y');
    await act(() => vi.advanceTimersByTimeAsync(100));

    expect(shownToast(refused)).toBeUndefined();
  });
});
