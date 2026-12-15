import { act, screen, within } from '@testing-library/react';
import { Activity, createContext, use, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast as noticeToast } from '@/lib/toast';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { EntityName } from './entity-name';
import {
  HEADER_BANNER_CODE_CLASS,
  HeaderBanner,
  HeaderBannerArea,
  type HeaderBannerSeverity,
} from './HeaderBanner';
import { closeBannerToasts, settleBannerToasts } from './header-banner-toast.test-helper';
import { Button } from './ui/base-button';
import { BaseToaster } from './ui/base-toast';

withAppStylesheet();

afterEach(async () => {
  vi.useRealTimers();
  await closeBannerToasts();
});

interface NoticeProps {
  readonly name: string;
  readonly shown?: boolean;
  readonly severity?: HeaderBannerSeverity;
  readonly onDismiss?: () => void;
  readonly busy?: boolean;
}

function Notice({ name, shown = true, severity = 'warning', onDismiss, busy }: NoticeProps) {
  if (!shown) return null;
  return (
    <HeaderBanner
      severity={severity}
      testId={name}
      onDismiss={onDismiss}
      dismissDisabled={busy}
      actions={
        <Button size="xs" variant="outline">
          {`Open ${name}`}
        </Button>
      }
    >
      {`${name} notice`}
    </HeaderBanner>
  );
}

function Window({ notices }: { notices: readonly NoticeProps[] }) {
  return (
    <>
      <BaseToaster />
      <HeaderBannerArea onFocusLost={() => document.getElementById('page-content')?.focus()}>
        {notices.map((notice) => (
          <Notice key={notice.name} {...notice} />
        ))}
        <main id="page-content" data-testid="page-content" tabIndex={-1}>
          <input aria-label="Title" />
        </main>
      </HeaderBannerArea>
    </>
  );
}

function closeButton(toast: HTMLElement): HTMLElement | null {
  return within(toast).queryByRole('button', { name: 'Close toast' });
}

async function parkPointerAwayFromTray(): Promise<void> {
  const park = document.body.appendChild(document.createElement('div'));
  park.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px';
  try {
    await userEvent.hover(park);
    expect(park.matches(':hover'), 'pointer is parked away from the toast tray').toBe(true);
  } finally {
    park.remove();
  }
}

function actionsInert(banner: HTMLElement, action: string): boolean {
  return within(banner).getByRole('button', { name: action }).closest('[inert]') !== null;
}

async function renderStackedBanners() {
  renderWithI18n(
    <Window
      notices={[
        { name: 'storage', onDismiss: () => {} },
        { name: 'first neighbor' },
        { name: 'second neighbor' },
        { name: 'update', severity: 'destructive' },
      ]}
    />,
  );
  const back = await screen.findByTestId('storage');
  const front = await screen.findByTestId('update');
  await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(true));
  expect(actionsInert(front, 'Open update')).toBe(false);
  return { back, front };
}

describe('a banner shown as a toast', () => {
  test('sits in the toast tray, not above the page', async () => {
    renderWithI18n(<Window notices={[{ name: 'storage', onDismiss: () => {} }]} />);

    const toast = await screen.findByTestId('storage');
    expect(toast.closest('[data-slot="toast-viewport"]')).not.toBeNull();
    expect(within(toast).getByText('storage notice')).toBeTruthy();
    expect(within(toast).getByRole('button', { name: 'Open storage' })).toBeTruthy();
  });

  test.each([
    ['destructive', 'error'],
    ['warning', 'warning'],
    ['info', 'info'],
  ] as const)('takes the %s colour as a %s toast', async (severity, type) => {
    renderWithI18n(<Window notices={[{ name: 'storage', severity }]} />);

    expect((await screen.findByTestId('storage')).dataset.type).toBe(type);
  });

  test('stays past any auto-close until the person closes it, and reports the close to its owner', async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    renderWithI18n(<Window notices={[{ name: 'storage', onDismiss }]} />);
    await act(() => vi.advanceTimersByTimeAsync(50));
    const toast = screen.getByTestId('storage');

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByTestId('storage')).toBe(toast);
    vi.useRealTimers();

    const close = closeButton(toast);
    if (close === null) throw new Error('the dismissible banner has no close button');
    await userEvent.click(close);
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  test('stays visible however many newer toasts arrive', async () => {
    await parkPointerAwayFromTray();
    renderWithI18n(<Window notices={[{ name: 'update', severity: 'destructive' }]} />);
    await screen.findByTestId('update');

    act(() => {
      for (const count of [1, 2, 3, 4])
        noticeToast.show({ title: `newer ${count}`, lifetime: { kind: 'until-closed' } });
    });
    await screen.findByText('newer 4');
    await page.getByRole('button', { name: 'Show earlier notifications' }).click();
    await expect.element(page.getByRole('button', { name: 'Open update' })).toBeVisible();
  });

  test('keeps a banner behind another toast shown while the pointer is on banner content', async () => {
    await parkPointerAwayFromTray();
    const { back, front } = await renderStackedBanners();

    await userEvent.hover(within(front).getByText('update notice'));
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(false));
    await userEvent.hover(within(back).getByRole('button', { name: 'Open storage' }));
    expect(actionsInert(back, 'Open storage')).toBe(false);

    await parkPointerAwayFromTray();
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(true));
  });

  test('keeps a banner behind another toast shown while keyboard focus is in it', async () => {
    await parkPointerAwayFromTray();
    const { back } = await renderStackedBanners();
    const title = screen.getByRole('textbox', { name: 'Title' });
    await userEvent.click(title);

    await userEvent.keyboard('{F6}');
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(false));
    const openStorage = within(back).getByRole('button', { name: 'Open storage' });
    const tabStops = screen
      .getByRole('region', { name: 'Notifications' })
      .querySelectorAll('[tabindex],button');
    for (let step = 0; step < tabStops.length; step++) {
      if (document.activeElement === openStorage) break;
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(openStorage);
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(false));

    await userEvent.click(title);
    expect(document.activeElement).toBe(title);
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(true));
  });

  test('keeps a banner open after the pointer leaves until its focused action is left', async () => {
    await parkPointerAwayFromTray();
    const { back, front } = await renderStackedBanners();
    await userEvent.hover(within(front).getByText('update notice'));
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(false));
    const action = within(back).getByRole('button', { name: 'Open storage' });
    await userEvent.click(action);
    expect(document.activeElement).toBe(action);

    await parkPointerAwayFromTray();
    expect(actionsInert(back, 'Open storage')).toBe(false);
    await userEvent.click(screen.getByRole('textbox', { name: 'Title' }));
    await vi.waitFor(() => expect(actionsInert(back, 'Open storage')).toBe(true));
  });

  test('keeps a surviving banner operable when the focused banner goes without a focusout event', async () => {
    function Tray({ notices }: { notices: readonly NoticeProps[] }) {
      return (
        <>
          <BaseToaster />
          {notices.map((notice) => (
            <Notice key={notice.name} {...notice} />
          ))}
          <input aria-label="Title" />
        </>
      );
    }
    const update: NoticeProps = { name: 'update', severity: 'destructive' };
    await parkPointerAwayFromTray();
    const { rerender } = renderWithI18n(
      <Tray notices={[{ name: 'storage', onDismiss: () => {} }, update]} />,
    );
    const back = await screen.findByTestId('storage');
    const front = await screen.findByTestId('update');
    await userEvent.click(screen.getByRole('textbox', { name: 'Title' }));
    await userEvent.keyboard('{F6}');
    const action = within(back).getByRole('button', { name: 'Open storage' });
    for (const stop of [
      front,
      within(front).getByRole('button', { name: 'Copy message' }),
      within(front).getByRole('button', { name: 'Open update' }),
      back,
      within(back).getByRole('button', { name: 'Copy message' }),
      within(back).getByRole('button', { name: 'Close toast' }),
      action,
    ]) {
      await userEvent.tab();
      expect(document.activeElement).toBe(stop);
    }

    const dropFocusOut = (event: FocusEvent) => event.stopImmediatePropagation();
    window.addEventListener('focusout', dropFocusOut, { capture: true });
    onTestFinished(() => window.removeEventListener('focusout', dropFocusOut, { capture: true }));
    rerender(<Tray notices={[update]} />);
    await vi.waitFor(() => expect(screen.queryByTestId('storage')).toBeNull());
    window.removeEventListener('focusout', dropFocusOut, { capture: true });

    expect(front).toHaveFocus();
    await userEvent.tab();
    expect(within(front).getByRole('button', { name: 'Copy message' })).toHaveFocus();
    await userEvent.tab();
    expect(within(front).getByRole('button', { name: 'Open update' })).toHaveFocus();
  });

  test('shows one toast, holding its content, after the tree it sits in is hidden and shown again', async () => {
    const onDismiss = vi.fn();
    function Host({ mode }: { mode: 'visible' | 'hidden' }) {
      return (
        <>
          <BaseToaster />
          <Activity mode={mode}>
            <Notice name="storage" onDismiss={onDismiss} />
          </Activity>
        </>
      );
    }
    const { rerender } = renderWithI18n(<Host mode="visible" />);
    await screen.findByTestId('storage');

    rerender(<Host mode="hidden" />);
    await vi.waitFor(() => expect(screen.queryByTestId('storage')).toBeNull());
    rerender(<Host mode="visible" />);
    await vi.waitFor(() =>
      expect(within(screen.getByTestId('storage')).getByText('storage notice')).toBeTruthy(),
    );
    await settleBannerToasts();

    expect(screen.getAllByTestId('storage')).toHaveLength(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  test('gives a banner the person cannot put aside no close button, and goes when its condition clears', async () => {
    const { rerender } = renderWithI18n(
      <Window notices={[{ name: 'update', severity: 'destructive' }]} />,
    );
    const toast = await screen.findByTestId('update');
    expect(closeButton(toast)).toBeNull();

    rerender(<Window notices={[{ name: 'update', severity: 'destructive', shown: false }]} />);
    await vi.waitFor(() => expect(screen.queryByTestId('update')).toBeNull());
  });

  test('does not count a toast closed because its condition cleared as the person dismissing it', async () => {
    const onDismiss = vi.fn();
    const { rerender } = renderWithI18n(<Window notices={[{ name: 'storage', onDismiss }]} />);
    await screen.findByTestId('storage');

    rerender(<Window notices={[{ name: 'storage', onDismiss, shown: false }]} />);
    await vi.waitFor(() => expect(screen.queryByTestId('storage')).toBeNull());
    expect(onDismiss).not.toHaveBeenCalled();
  });

  test('hides the close button while the banner is busy', async () => {
    const notice = { name: 'tab', onDismiss: () => {} };
    const { rerender } = renderWithI18n(<Window notices={[{ ...notice, busy: true }]} />);
    const toast = await screen.findByTestId('tab');
    expect(closeButton(toast)).toBeNull();

    rerender(<Window notices={[{ ...notice, busy: false }]} />);
    await vi.waitFor(() => expect(closeButton(screen.getByTestId('tab'))).not.toBeNull());
  });

  test('shows each banner as its own toast', async () => {
    renderWithI18n(
      <Window
        notices={[
          { name: 'storage', onDismiss: () => {} },
          { name: 'update', severity: 'destructive' },
        ]}
      />,
    );

    const storage = await screen.findByTestId('storage');
    const update = await screen.findByTestId('update');
    expect(storage).not.toBe(update);
    expect(within(update).queryByText('storage notice')).toBeNull();
  });

  test('keeps one toast on screen when its severity changes', async () => {
    const { rerender } = renderWithI18n(<Window notices={[{ name: 'storage' }]} />);
    await screen.findByTestId('storage');

    rerender(<Window notices={[{ name: 'storage', severity: 'destructive' }]} />);
    await vi.waitFor(() => expect(screen.getByTestId('storage').dataset.type).toBe('error'));
    expect(screen.getAllByTestId('storage')).toHaveLength(1);
  });

  test('renders its content in its own tree, so it reads the context it sits in', async () => {
    const Brain = createContext('none');
    function BrainName() {
      return <span>{`Brain ${use(Brain)}`}</span>;
    }
    renderWithI18n(
      <>
        <BaseToaster />
        <Brain value="Betabound">
          <HeaderBanner severity="info" testId="brain" actions={<BrainName />}>
            brain notice
          </HeaderBanner>
        </Brain>
      </>,
    );

    expect(within(await screen.findByTestId('brain')).getByText('Brain Betabound')).toBeTruthy();
  });

  test('hands focus to the host when the toast holding it goes away', async () => {
    const { rerender } = renderWithI18n(<Window notices={[{ name: 'storage' }]} />);
    const action = within(await screen.findByTestId('storage')).getByRole('button', {
      name: 'Open storage',
    });
    action.focus();

    rerender(<Window notices={[{ name: 'storage', shown: false }]} />);
    expect(document.activeElement).toBe(screen.getByTestId('page-content'));
  });

  test('hands focus to the host when the person closes the banner from the keyboard', async () => {
    function Owner() {
      const [shown, setShown] = useState(true);
      return <Window notices={[{ name: 'storage', shown, onDismiss: () => setShown(false) }]} />;
    }
    renderWithI18n(<Owner />);
    const close = closeButton(await screen.findByTestId('storage'));
    if (close === null) throw new Error('the dismissible banner has no close button');
    close.focus();
    expect(document.activeElement).toBe(close);

    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(screen.queryByTestId('storage')).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId('page-content'));
  });

  test('moves the other toasts clear of a banner whose content grows after it shows', async () => {
    function Stack({ detail }: { detail: string }) {
      return (
        <>
          <BaseToaster />
          <HeaderBanner severity="warning" testId="storage" onDismiss={() => {}}>
            storage notice
          </HeaderBanner>
          <HeaderBanner severity="destructive" testId="update" detail={detail}>
            update notice
          </HeaderBanner>
        </>
      );
    }
    await parkPointerAwayFromTray();
    const { rerender } = renderWithI18n(<Stack detail="Reload to update." />);
    const back = await screen.findByTestId('storage');
    const front = await screen.findByTestId('update');
    expect(front.inert).toBe(false);
    await userEvent.hover(within(front).getByText('update notice'));
    const clear = () =>
      expect(back.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        front.getBoundingClientRect().top,
      );
    await vi.waitFor(clear, { timeout: 3000 });
    const heightBefore = front.getBoundingClientRect().height;

    rerender(
      <Stack detail={'Reload to update, since this window runs an older build. '.repeat(6)} />,
    );

    await vi.waitFor(
      () => expect(front.getBoundingClientRect().height).toBeGreaterThan(heightBefore + 40),
      { timeout: 3000 },
    );
    await vi.waitFor(clear, { timeout: 3000 });
  });

  test('leaves focus alone when a banner the person already left goes away', async () => {
    const { rerender } = renderWithI18n(<Window notices={[{ name: 'storage' }]} />);
    await screen.findByTestId('storage');
    const title = screen.getByRole('textbox', { name: 'Title' });
    title.focus();

    rerender(<Window notices={[{ name: 'storage', shown: false }]} />);
    expect(document.activeElement).toBe(title);
  });

  test('leaves focus where the person was typing when a banner appears', async () => {
    const { rerender } = renderWithI18n(<Window notices={[]} />);
    const title = screen.getByRole('textbox', { name: 'Title' });
    await userEvent.click(title);

    rerender(<Window notices={[{ name: 'storage' }]} />);
    await screen.findByTestId('storage');
    expect(document.activeElement).toBe(title);
  });
});

describe('a banner toast in each default theme', () => {
  test.each(THEMES)(
    'keeps every part of a banner readable in the %s theme: message, detail, a name in the detail, command chip and action',
    async (theme) => {
      applyTheme(theme);
      await parkPointerAwayFromTray();
      const severities = ['destructive', 'warning', 'info'] as const;
      renderWithI18n(
        <>
          <BaseToaster />
          {severities.map((severity) => (
            <HeaderBanner
              key={severity}
              severity={severity}
              testId={severity}
              onDismiss={() => {}}
              actions={
                <Button size="xs" variant="outline">
                  Open trash
                </Button>
              }
              detail={
                <>
                  Restarting closes the server for <EntityName>Research notes</EntityName> and its
                  connected agents.
                </>
              }
            >
              This brain is full. Run <code className={HEADER_BANNER_CODE_CLASS}>ok status</code> to
              check it.
            </HeaderBanner>
          ))}
        </>,
      );

      for (const severity of severities) {
        const banner = await screen.findByTestId(severity);
        expect(banner.inert).toBe(false);
        await vi.waitFor(() => expect(within(banner).getByText('ok status')).toBeTruthy());
        await Promise.all(
          banner.getAnimations({ subtree: true }).map((animation) => animation.finished),
        );
        const report = await colorContrastOf(banner);
        const evidence = JSON.stringify(report);
        expect(report.checked.length, evidence).toBeGreaterThanOrEqual(5);
        expect(
          report.checked.filter((html) => html.startsWith('<bdi data-slot="entity-name"')),
          evidence,
        ).toHaveLength(1);
        expect(report.failing, evidence).toEqual([]);
        expect(report.undetermined, evidence).toEqual([]);
      }
    },
  );
});

test('a page update reaches all three banner slots and moves the neighboring notice clear after reflow', async () => {
  const Brain = createContext('Missing page context');
  function Name() {
    return use(Brain);
  }
  function Page({
    name,
    detail,
    extraAction,
  }: {
    name: string;
    detail: string;
    extraAction?: boolean;
  }) {
    return (
      <>
        <Brain value={name}>
          <HeaderBanner
            severity="info"
            detail={
              <p>
                <Name /> {detail}
              </p>
            }
            actions={
              <>
                {extraAction && <Button>Download a copy of the connection report</Button>}
                <Button>
                  <Name />
                </Button>
              </>
            }
          >
            <Name />
          </HeaderBanner>
        </Brain>
        <BaseToaster />
      </>
    );
  }
  await page.viewport(720, 480);
  noticeToast.show({ title: 'Neighbor', lifetime: { kind: 'until-closed' } });
  const view = renderWithI18n(<Page name="First brain" detail="Connecting" />, {
    reactStrictMode: true,
  });
  const card = await screen.findByRole('dialog', { name: 'First brain' });
  expect(card).toHaveAccessibleDescription('First brain Connecting');
  expect(within(card).getByRole('button', { name: 'First brain' })).toBeVisible();
  const neighbor = screen.getByRole('dialog', { name: 'Neighbor' });
  await document.fonts.ready;
  const geometry = () => ({
    height: card.getBoundingClientRect().height,
    top: card.getBoundingClientRect().top,
    neighborBottom: neighbor.getBoundingClientRect().bottom,
  });
  const initial = geometry();
  expect(initial.neighborBottom).toBeLessThanOrEqual(initial.top);
  const detail = 'Waiting for the server to reconnect. '.repeat(5).trim();
  view.rerender(<Page name="Current brain" detail={detail} />);
  expect(screen.getByRole('dialog', { name: 'Current brain' })).toBe(card);
  expect(card).toHaveAccessibleDescription(`Current brain ${detail}`);
  expect(within(card).getByRole('button', { name: 'Current brain' })).toBeVisible();
  const grown = geometry();
  expect(grown.height).toBeGreaterThan(initial.height);
  expect(grown.neighborBottom).toBeLessThan(initial.neighborBottom);
  expect(grown.neighborBottom).toBeLessThanOrEqual(grown.top);
  view.rerender(<Page name="Current brain" detail={detail} extraAction />);
  expect(
    within(card).getByRole('button', { name: 'Download a copy of the connection report' }),
  ).toBeVisible();
  const withActions = geometry();
  expect(withActions.height).toBeGreaterThan(grown.height);
  expect(withActions.neighborBottom).toBeLessThan(grown.neighborBottom);
  expect(withActions.neighborBottom).toBeLessThanOrEqual(withActions.top);
  await page.viewport(320, 480);
  await expect.poll(() => geometry().height).toBeGreaterThan(withActions.height);
  const narrow = geometry();
  expect(narrow.neighborBottom).toBeLessThan(withActions.neighborBottom);
  expect(narrow.neighborBottom).toBeLessThanOrEqual(narrow.top);
});
