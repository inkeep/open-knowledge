import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { DocumentListEntrySchema } from '@inkeep/openknowledge-core/schemas/api';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { Fragment, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { RAGE_STREAK_TO_REVEAL } from '@/components/blob-run/ok-blob-runner-logic';
import { CreateView } from '@/components/empty-state/CreateView';
import { RecentFiles } from '@/components/empty-state/RecentFiles';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { HomeComposer } from '@/components/home/composer/HomeComposer';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { MASCOT_VIEW_TRANSITION_NAME } from '@/lib/view-transition';
import { DOUBLE_TAP_MS } from './gestures/use-double-tap';
import { HomeBlobStage } from './HomeBlobStage';
import { BlobBody } from './motion/blob-body';
import { deformedSkin } from './motion/blob-skin';
import { useHomeBlob } from './use-home-blob';

const BRAINS = [{ id: 'alpha', name: 'field-notes', path: '/acme/field-notes/' }];

let query: QueryClient;

function Home({ cards, pane = false }: { cards: readonly string[]; pane?: boolean }) {
  const blob = useHomeBlob();
  const Page = pane ? ScrollingPane : Fragment;
  return (
    <Page>
      <h1 tabIndex={-1} data-slot="arrival-heading">
        Home
      </h1>
      <div className="mt-24 flex w-[40rem] flex-col">
        <HomeComposer brains={BRAINS} onOpen={() => {}} blob={blob} />
      </div>
      <div className="mt-24">
        <HomeBlobStage blob={blob} onRageStreak={blob.run}>
          <p>Jump back in cards</p>
          <ul className="flex gap-8">
            {cards.map((name) => (
              <li key={name} data-blob-perch={name} className="h-24 w-40 border">
                {name}
              </li>
            ))}
          </ul>
        </HomeBlobStage>
      </div>
    </Page>
  );
}

function ScrollingPane({ children }: { children: ReactNode }) {
  return (
    <div data-testid="pane" className="ms-64 h-[44rem] w-[48rem] overflow-y-auto">
      {children}
    </div>
  );
}

function renderHome(
  cards: readonly string[] = ['Alpha', 'Beta'],
  pane = false,
  content?: ReactNode,
) {
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: { mcpLauncher: 'cloud' },
    agents: { endpoint: () => new Promise(() => {}) },
    shell: { detectProtocol: async () => ({ installed: false }) },
  } as unknown as OkDesktopBridge;
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <SettingsPageOpenerContext value={async () => {}}>
          <TooltipProvider>
            {content === undefined ? (
              <Home cards={cards} pane={pane} />
            ) : (
              <ExternalHandoffGateProvider>{content}</ExternalHandoffGateProvider>
            )}
          </TooltipProvider>
        </SettingsPageOpenerContext>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

async function letOut() {
  const peek = page.getByTestId('home-blob-peek').element().querySelector('svg');
  if (peek === null) throw new Error('the peeking blob drew no svg');
  await userEvent.click(peek, { force: true });
  await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
}

async function landed() {
  const shell = page.getByTestId('home-blob-out').element();
  let previous = '';
  await expect
    .poll(
      () => {
        const now = shell.querySelector('svg')?.getBoundingClientRect();
        const here = `${now?.x.toFixed(1)},${now?.y.toFixed(1)},${now?.width.toFixed(1)}`;
        const still = here === previous;
        previous = here;
        return still;
      },
      { interval: 120, timeout: 5000 },
    )
    .toBe(true);
}

function leanOf(figure: Element) {
  const { a, b } = new DOMMatrix(getComputedStyle(figure).transform);
  return (Math.atan2(b, a) * 180) / Math.PI;
}

async function rageClick(times: number, advance: (ms: number) => void) {
  await landed();
  await tapAfter(Array<number>(times).fill(100), advance);
}

async function reduceMotion() {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
}

function oneClock() {
  let clock = 10_000;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const now = vi.spyOn(performance, 'now').mockReturnValue(clock);
  onTestFinished(() => now.mockRestore());
  return (ms: number) => {
    clock += ms;
    now.mockReturnValue(clock);
    act(() => vi.advanceTimersByTime(ms));
  };
}

async function tapAfter(gaps: readonly number[], advance: (ms: number) => void) {
  const blob = page.getByTestId('home-blob-out').element().querySelector('svg');
  if (blob === null) throw new Error('the roaming blob drew no svg');
  for (const gap of gaps) {
    advance(gap);
    await userEvent.click(blob, { force: true });
  }
}

function press(target: EventTarget, type: string, x: number, y: number, pointerId = 1) {
  const held = type === 'pointerdown' || type === 'pointermove';
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerId,
      button: type === 'pointermove' ? -1 : 0,
      buttons: held ? 1 : 0,
    }),
  );
}

async function liftHim() {
  const shell = page.getByTestId('home-blob-out').element();
  await expect.poll(() => cardUnder(shell), { interval: 120, timeout: 5000 }).not.toBeNull();
  const start = shell.getBoundingClientRect();
  const x = start.left + start.width / 2;
  const y = start.top + start.height / 2;
  press(shell, 'pointerdown', x, y);
  for (let step = 1; step <= 6; step++) press(shell, 'pointermove', x, y - step * 20);
  await expect.poll(() => shell.getBoundingClientRect().top < start.top - 60).toBe(true);
  return { shell, x, y: y - 120 };
}

function cardUnder(shell: Element) {
  const blob = shell.getBoundingClientRect();
  const middle = blob.left + blob.width / 2;
  for (const card of document.querySelectorAll('[data-blob-perch]')) {
    const edge = card.getBoundingClientRect();
    if (middle > edge.left && middle < edge.right && Math.abs(blob.bottom - edge.top) < 2)
      return card.getAttribute('data-blob-perch');
  }
  return null;
}

async function mouse(
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
  x: number,
  y: number,
  held = true,
) {
  const frame = window.frameElement?.getBoundingClientRect();
  await cdp().send('Input.dispatchMouseEvent', {
    type,
    x: x + (frame?.left ?? 0),
    y: y + (frame?.top ?? 0),
    button: held || type === 'mouseReleased' ? 'left' : 'none',
    buttons: held && type !== 'mouseReleased' ? 1 : 0,
    clickCount: 1,
  });
}

async function finger(type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect();
  await cdp().send('Input.dispatchTouchEvent', {
    type,
    touchPoints:
      type === 'touchEnd' ? [] : [{ x: x + (frame?.left ?? 0), y: y + (frame?.top ?? 0) }],
  });
}

async function frames(count: number) {
  for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
}

beforeEach(() => {
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  query.clear();
  delete window.okDesktop;
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('the blob on Home', () => {
  test('a floor impact widens the lower outline and fill, then restores the resting shape', () => {
    const bounds = { left: 0, right: 800, top: 0, floor: 600 };
    const body = new BlobBody(400, bounds.floor);
    body.throw(0, 1000);
    body.step(1 / 30, [], bounds);
    const skin = deformedSkin(body);
    if (skin === null) throw new Error('expected an impact deformation');
    const context = document.createElement('canvas').getContext('2d');
    if (context === null) throw new Error('expected a canvas context');
    for (const d of [skin.outline, skin.backdrop]) {
      const path = new Path2D(d);
      const rightEdge = (y: number) => {
        for (let x = 36; x >= 15; x--) if (context.isPointInPath(path, x, y)) return x;
        throw new Error('missing skin at sample height');
      };
      expect(rightEdge(21) - rightEdge(9)).toBeGreaterThan(4);
    }
    for (let i = 0; i < 90; i++) body.step(1 / 30, [], bounds);
    expect(deformedSkin(body)).toBeNull();
  });

  test('peeks from behind the Ask box until clicked, then comes out over the cards', async () => {
    renderHome();
    await expect.element(page.getByTestId('home-blob-peek')).toBeVisible();

    await letOut();

    expect(page.getByTestId('home-blob-peek').query()).toBeNull();
    await expect.element(page.getByText('Jump back in cards')).toBeVisible();
  });

  test('he is the same size peeking and roaming', async () => {
    renderHome();
    const peek = page.getByTestId('home-blob-peek').element().querySelector('svg');
    if (peek === null) throw new Error('the peeking blob drew no svg');
    const peekWidth = Number.parseFloat(getComputedStyle(peek).width);

    await letOut();

    const roam = page.getByTestId('home-blob-out').element().querySelector('svg');
    if (roam === null) throw new Error('the roaming blob drew no svg');
    const roamWidth = Number.parseFloat(getComputedStyle(roam).width);
    expect(peekWidth).toBeGreaterThan(0);
    expect(roamWidth).toBeCloseTo(peekWidth, 0);
  });

  test('a tap stops him, then quick taps open Blob Run in place of the cards; Close or Escape brings them back', async () => {
    renderHome();
    const advance = oneClock();
    await letOut();

    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    await expect.element(page.getByTestId('home-blob-run')).toBeVisible();
    expect(page.getByText('Jump back in cards').query()).toBeNull();

    await page.getByRole('button', { name: 'Close Blob Run' }).click();
    await expect.element(page.getByText('Jump back in cards')).toBeVisible();

    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    await expect.element(page.getByTestId('home-blob-run')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByText('Jump back in cards')).toBeVisible();
  });

  test('Blob Run opens on the twelfth quick click, not the eleventh', async () => {
    renderHome();
    await letOut();
    await landed();
    const advance = oneClock();

    await tapAfter(Array<number>(11).fill(100), advance);
    expect(page.getByTestId('home-blob-out').query()).not.toBeNull();
    expect(page.getByTestId('home-blob-run').query()).toBeNull();

    await tapAfter([100], advance);
    expect(page.getByTestId('home-blob-run').query()).not.toBeNull();
  });

  test('closing Blob Run from the keyboard puts focus on the page heading', async () => {
    renderHome();
    const advance = oneClock();
    await letOut();
    const heading = page.getByRole('heading', { name: 'Home' });

    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    page.getByRole('button', { name: 'Close Blob Run' }).element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(heading).toHaveFocus();

    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    page.getByRole('button', { name: 'Close Blob Run' }).element().focus();
    await userEvent.keyboard('{Escape}');
    await expect.element(heading).toHaveFocus();
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
  });

  test('Escape that closes a Home menu leaves Blob Run open', async () => {
    renderHome();
    const advance = oneClock();
    await letOut();
    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    await expect.element(page.getByTestId('home-blob-run')).toBeVisible();

    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await expect.poll(() => page.getByRole('menu').query()).toBeNull();
    await expect.element(page.getByTestId('home-blob-run')).toBeVisible();
  });

  test('a few taps only pet him; he stays out', async () => {
    renderHome();
    const advance = oneClock();
    await letOut();

    await rageClick(3, advance);

    expect(page.getByTestId('home-blob-run').query()).toBeNull();
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
  });

  test('clicking into the Ask box sends him back behind it', async () => {
    renderHome();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await letOut();

    await page.getByRole('textbox', { name: 'Ask an agent' }).click();

    await expect.element(page.getByTestId('home-blob-peek')).toBeVisible();
    expect(page.getByTestId('home-blob-out').query()).toBeNull();
  });

  test('clicking into the Ask box while Blob Run is open closes it, so arrow keys move the caret', async () => {
    renderHome();
    const advance = oneClock();
    await letOut();
    await rageClick(RAGE_STREAK_TO_REVEAL + 2, advance);
    await expect.element(page.getByTestId('home-blob-run')).toBeVisible();

    const ask = page.getByRole('textbox', { name: 'Ask an agent' });
    await ask.click();
    await userEvent.keyboard('first line{Shift>}{Enter}{/Shift}second line');
    const askBox = ask.element();
    const caret = () => {
      const selection = document.getSelection();
      const node = selection?.anchorNode ?? null;
      if (node === null || !askBox.contains(node)) return null;
      return [node.textContent, selection?.anchorOffset ?? null];
    };
    const atEnd = caret();
    expect(atEnd).not.toBeNull();
    await userEvent.keyboard('{ArrowUp}');

    expect(page.getByTestId('home-blob-run').query()).toBeNull();
    await expect.element(ask).toHaveFocus();
    const moved = caret();
    expect(moved).not.toBeNull();
    expect(moved).not.toEqual(atEnd);
  });

  test('with reduced motion he moves without easing while the Ask box has focus', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    renderHome();

    await page.getByRole('textbox', { name: 'Ask an agent' }).click();

    const peek = page.getByTestId('home-blob-peek').element().querySelector('.ok-home-blob-peek');
    if (peek === null) throw new Error('the peeking blob has no body');
    await expect.poll(() => peek.hasAttribute('data-watching')).toBe(true);
    expect(getComputedStyle(peek).transitionDuration).toBe('0s');

    const chooseAgent = page.getByRole('button', { name: 'Choose agent' });
    act(() => chooseAgent.element().focus());
    expect(chooseAgent.element()).toHaveFocus();
    expect(peek).toBeInTheDocument();
    expect(peek.hasAttribute('data-watching')).toBe(false);
  });

  test('left alone for 20 seconds he goes back behind the Ask box', async () => {
    renderHome();
    await letOut();
    const advance = oneClock();
    await rageClick(1, advance);

    advance(19_000);
    expect(page.getByTestId('home-blob-peek').query()).toBeNull();

    advance(1_000);
    vi.useRealTimers();
    await expect.element(page.getByTestId('home-blob-peek'), { timeout: 4000 }).toBeVisible();
  });

  test('a double click sends him home; a third quick click keeps him out', async () => {
    await reduceMotion();
    renderHome();
    await letOut();
    await landed();
    const advance = oneClock();

    await tapAfter([0, 100, 100], advance);
    advance(DOUBLE_TAP_MS + 50);
    expect(page.getByTestId('home-blob-out').query()).not.toBeNull();

    await tapAfter([1000, 100], advance);
    advance(DOUBLE_TAP_MS + 50);
    expect(page.getByTestId('home-blob-out').query()).toBeNull();
    await expect.element(page.getByTestId('home-blob-peek')).toBeVisible();
  });

  test('uneven quick taps that keep up a rage streak never send him home', async () => {
    await reduceMotion();
    renderHome();
    await letOut();
    await landed();
    const advance = oneClock();

    await tapAfter([0, 100, 100, 400, 200], advance);
    advance(DOUBLE_TAP_MS + 50);

    expect(page.getByTestId('home-blob-out').query()).not.toBeNull();
    expect(page.getByTestId('home-blob-peek').query()).toBeNull();
  });

  test('Blob Run stays open when the tap that opens it is also a double tap', async () => {
    await reduceMotion();
    renderHome();
    await letOut();
    await landed();
    const advance = oneClock();

    await tapAfter(
      [0, 100, 100, ...Array<number>(RAGE_STREAK_TO_REVEAL - 3).fill(200), 400, 200],
      advance,
    );
    expect(page.getByTestId('home-blob-run').query()).not.toBeNull();
    advance(DOUBLE_TAP_MS + 50);

    expect(page.getByTestId('home-blob-run').query()).not.toBeNull();
    expect(page.getByTestId('home-blob-peek').query()).toBeNull();
  });

  test('hovering a card brings him over to it', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    onTestFinished(() => random.mockRestore());
    renderHome(['Alpha', 'Beta', 'Gamma']);
    await letOut();
    const shell = page.getByTestId('home-blob-out').element();
    await expect.poll(() => cardUnder(shell), { timeout: 4000 }).toBe('Beta');

    await userEvent.hover(page.getByText('Alpha').element());

    let reached: string | null = null;
    await expect
      .poll(
        () => {
          reached = cardUnder(shell);
          return reached !== null && reached !== 'Beta';
        },
        { timeout: 4000 },
      )
      .toBe(true);
    expect(reached).toBe('Alpha');
  });

  test('on a hovered card he stays put, leans toward it and rides along when the card moves', async () => {
    renderHome();
    await letOut();
    await landed();
    const beta = page.getByText('Beta').element();
    if (!(beta instanceof HTMLElement)) throw new Error('the Beta card is not an HTML element');
    const shell = page.getByTestId('home-blob-out').element();
    const figure = shell.firstElementChild;
    if (figure === null) throw new Error('the roaming blob has no figure');

    await userEvent.hover(beta);

    await expect.poll(() => leanOf(figure), { timeout: 4000 }).toBeGreaterThan(10);

    beta.style.marginTop = '24px';

    await expect
      .poll(
        () => Math.abs(shell.getBoundingClientRect().bottom - beta.getBoundingClientRect().top),
        { timeout: 2000 },
      )
      .toBeLessThan(2);
  });

  test('he follows a drag that outruns him, and letting go does not count as a tap', async () => {
    await page.viewport(1280, 900);
    onTestFinished(() => page.viewport(414, 896));
    renderHome();
    await letOut();
    await landed();
    const shell = page.getByTestId('home-blob-out').element();
    const start = shell.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;
    const far = { x: x - 120, y: y - 60 };
    expect(shell.contains(document.elementFromPoint(far.x, far.y))).toBe(false);
    const advance = oneClock();

    await mouse('mouseMoved', x, y, false);
    await mouse('mousePressed', x, y);
    await mouse('mouseMoved', x - 10, y - 10);
    await mouse('mouseMoved', far.x, far.y);
    await expect
      .poll(() => {
        const now = shell.getBoundingClientRect();
        return Math.hypot(now.left + now.width / 2 - far.x, now.top + now.height / 2 - far.y);
      })
      .toBeLessThan(10);
    await mouse('mouseReleased', far.x, far.y);
    await landed();

    await tapAfter([100, 100], advance);
    advance(DOUBLE_TAP_MS + 50);

    await expect.element(page.getByTestId('home-blob-peek'), { timeout: 4000 }).toBeVisible();
  });

  test('a slow, steady pull picks him up once it has gone past the drag threshold', async () => {
    renderHome();
    await letOut();
    await landed();
    const shell = page.getByTestId('home-blob-out').element();
    const start = shell.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;

    press(shell, 'pointerdown', x, y);
    for (let step = 1; step <= 48; step++) press(shell, 'pointermove', x, y - step * 0.25);

    await expect.poll(() => shell.getBoundingClientRect().top < start.top - 6).toBe(true);
    press(shell, 'pointerup', x, y - 12);
  });

  test('a finger that first pressed part of his drawing keeps carrying him once the drag starts', async () => {
    renderHome();
    await letOut();
    await landed();
    const shell = page.getByTestId('home-blob-out').element();
    const start = shell.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;
    const captors: { touch: boolean; target: EventTarget | null }[] = [];
    shell.addEventListener('gotpointercapture', (event) => {
      captors.push({ touch: event.pointerType === 'touch', target: event.target });
    });
    let down = false;
    onTestFinished(async () => {
      if (down) await finger('touchEnd', x, y);
    });

    await finger('touchStart', x, y);
    down = true;
    for (let step = 1; step <= 6; step++) await finger('touchMove', x, y - step * 20);

    expect(captors[0]?.touch).toBe(true);
    expect(captors[0]?.target !== shell && shell.contains(captors[0]?.target as Node)).toBe(true);
    await expect.poll(() => shell.getBoundingClientRect().top < start.top - 60).toBe(true);
    await finger('touchEnd', x, y - 120);
    down = false;
    await landed();
  });

  test.each(['pointercancel', 'lostpointercapture'])(
    'a drag that ends in %s lets go of him and he falls back down',
    async (ending) => {
      renderHome();
      await letOut();
      const { shell, x, y } = await liftHim();
      const held = shell.getBoundingClientRect().top;

      press(shell, ending, x, y);

      await expect
        .poll(() => shell.getBoundingClientRect().top > held + 40, { timeout: 3000 })
        .toBe(true);
      await landed();
    },
  );

  test('a second finger neither takes him from the first nor drops him', async () => {
    renderHome();
    await letOut();
    const { shell, x, y } = await liftHim();
    const held = shell.getBoundingClientRect();

    press(shell, 'pointerdown', x + 4, y, 2);
    press(shell, 'pointerup', x + 4, y, 2);
    for (let step = 1; step <= 6; step++) press(shell, 'pointermove', x + step * 25, y);

    await expect
      .poll(() => shell.getBoundingClientRect().left > held.left + 80, { timeout: 3000 })
      .toBe(true);
    press(shell, 'pointerup', x + 150, y);
    await landed();
  });

  test('a press let go away from him does not pick him up when the pointer later passes over', async () => {
    renderHome();
    await letOut();
    await landed();
    const shell = page.getByTestId('home-blob-out').element();
    const start = shell.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;

    press(shell, 'pointerdown', x, y);
    press(document.body, 'pointerup', x, y);
    for (let step = 1; step <= 6; step++)
      shell.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: x + step * 30,
          clientY: y - step * 30,
          pointerId: 1,
          buttons: 0,
        }),
      );
    await frames(30);

    const after = shell.getBoundingClientRect();
    expect(Math.abs(after.left - start.left)).toBeLessThan(10);
    expect(Math.abs(after.top - start.top)).toBeLessThan(10);

    press(shell, 'pointerdown', x, y);
    for (let step = 1; step <= 6; step++) press(shell, 'pointermove', x, y - step * 20);
    await expect.poll(() => shell.getBoundingClientRect().top < start.top - 60).toBe(true);
  });

  test('pressing him behind the Ask box and dragging pulls him straight out', async () => {
    renderHome();
    const peek = page.getByTestId('home-blob-peek').element().querySelector('.ok-home-blob-peek');
    if (peek === null) throw new Error('the peeking blob has no body');
    const start = peek.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;

    press(peek, 'pointerdown', x, y);
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
    const shell = page.getByTestId('home-blob-out').element();
    for (let step = 1; step <= 8; step++) press(shell, 'pointermove', x - step * 25, y - step * 5);

    await expect.poll(() => shell.getBoundingClientRect().left < start.left - 120).toBe(true);
  });

  test('a press on the peek that has not moved yet holds him where he came out', async () => {
    await page.viewport(1280, 900);
    onTestFinished(() => page.viewport(414, 896));
    renderHome();
    const peek = page.getByTestId('home-blob-peek').element().querySelector('.ok-home-blob-peek');
    if (peek === null) throw new Error('the peeking blob has no body');
    const start = peek.getBoundingClientRect();
    const x = start.left + start.width / 2;
    let y = start.top + 1;
    while (y < start.bottom && !peek.contains(document.elementFromPoint(x, y))) y++;

    await mouse('mouseMoved', x, y, false);
    await mouse('mousePressed', x, y);
    try {
      await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
      const shell = page.getByTestId('home-blob-out').element();
      await frames(2);
      const out = shell.getBoundingClientRect();
      const card = document.querySelector('[data-blob-perch]');
      if (card === null) throw new Error('no card to hover');
      card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerId: 2 }));
      await frames(60);

      const after = shell.getBoundingClientRect();
      expect(Math.abs(after.left - out.left)).toBeLessThan(2);
      expect(Math.abs(after.top - out.top)).toBeLessThan(2);
    } finally {
      await mouse('mouseReleased', x, y);
    }
  });

  test('with reduced motion the peek offers no drag, a click lets him out, and turning motion on later carries nothing', async () => {
    await reduceMotion();
    renderHome();
    const peek = page.getByTestId('home-blob-peek').element().querySelector('.ok-home-blob-peek');
    if (peek === null) throw new Error('the peeking blob has no body');
    expect(getComputedStyle(peek).cursor).not.toBe('grab');
    expect(getComputedStyle(peek).touchAction).not.toBe('none');

    await letOut();
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    await expect.poll(() => matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);
    await landed();
    const shell = page.getByTestId('home-blob-out').element();
    const start = shell.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;
    for (let step = 1; step <= 6; step++) press(shell, 'pointermove', x, y - step * 20);
    await frames(30);

    expect(shell.getBoundingClientRect().top).toBeGreaterThan(start.top - 10);
  });

  test('thrown hard left inside a scrolling page, he bounces off its edge instead of leaving it', async () => {
    await page.viewport(1280, 900);
    onTestFinished(() => page.viewport(414, 896));
    renderHome(undefined, true);
    await letOut();
    const { shell, x, y } = await liftHim();
    for (let step = 1; step <= 6; step++) press(shell, 'pointermove', x - step * 80, y);
    press(shell, 'pointerup', x - 480, y);
    const pane = page.getByTestId('pane').element().getBoundingClientRect();
    const figure = shell.firstElementChild;
    if (figure === null) throw new Error('the roaming blob has no figure');

    for (let i = 0; i < 30; i++) {
      await frames(2);
      expect(shell.getBoundingClientRect().left).toBeGreaterThanOrEqual(pane.left - 1);
      const { a, b, c, d } = new DOMMatrix(getComputedStyle(figure).transform);
      expect(a * d - b * c).toBeCloseTo(1, 4);
    }
    await landed();
    expect(shell.getBoundingClientRect().left).toBeGreaterThanOrEqual(pane.left - 1);
  });
});

describe.each(['existing-repo', 'new-project'] as const)('the blob in %s', (scenario) => {
  async function removeLastAgent() {
    localStorage.removeItem('ok-acp-registered-agents-v1');
    act(() => reloadRegisteredAgentsFromStorage());
    await expect.element(page.getByTestId('create-no-agents')).toBeVisible();
    expect(page.getByTestId('create-prompt-card').query()).toBeNull();
  }

  test('reserves no space for absent recents', async () => {
    const recentFiles =
      scenario === 'existing-repo' ? (
        <RecentFiles entries={[DocumentListEntrySchema.parse({ kind: 'folder', path: 'docs' })]} />
      ) : undefined;
    renderHome([], false, <CreateView scenario={scenario} recentFiles={recentFiles} />);
    const view = page.getByTestId('create-view').element();
    const action = page.getByRole('button', { name: /or create a new file/ });
    await expect.element(action).toBeVisible();
    const clearance =
      view.getBoundingClientRect().bottom - action.element().getBoundingClientRect().bottom;
    expect(clearance).toBeCloseTo(Number.parseFloat(getComputedStyle(view).paddingBottom), 1);
  });

  test.each(['release', 'another tap'])('stays out past idle after %s', async (interaction) => {
    await reduceMotion();
    renderHome([], false, <CreateView scenario={scenario} />);
    const advance = oneClock();
    await letOut();
    if (interaction === 'another tap') await tapAfter([4_000], advance);

    advance(21_000);
    expect(page.getByTestId('home-blob-out').query()).not.toBeNull();

    await tapAfter([0, 100], advance);
    advance(DOUBLE_TAP_MS);
    expect(page.getByTestId('home-blob-peek').query()).not.toBeNull();
  });

  test('removes the released mascot but keeps recent files when the last agent disappears', async () => {
    renderHome([], false, <CreateView scenario={scenario} recentFiles={<p>Recent notes</p>} />);
    await letOut();
    await removeLastAgent();
    await expect.element(page.getByText('Recent notes')).toBeVisible();
    expect(page.getByTestId('home-blob-out').query()).toBeNull();
  });

  test('forgets input focus when the last agent disappears', async () => {
    renderHome([], false, <CreateView scenario={scenario} />);
    const watching = () =>
      page.getByTestId('home-blob-peek').element().firstElementChild?.hasAttribute('data-watching');
    await userEvent.click(page.getByRole('textbox', { name: 'Ask an agent' }));
    expect(watching()).toBe(true);
    await removeLastAgent();
    act(() => registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' }));
    await expect.element(page.getByTestId('home-blob-peek')).toBeVisible();
    expect(watching()).toBe(false);
  });

  test('shares the runner transition only with the roaming editor mascot', async () => {
    renderHome(
      [],
      false,
      <>
        <Home cards={[]} />
        <CreateView />
        <div data-testid="revealing-editor">
          <CreateView scenario={scenario} onRageStreak={vi.fn()} />
        </div>
      </>,
    );
    const owners = () =>
      Array.from(document.querySelectorAll('*')).filter(
        (element) => getComputedStyle(element).viewTransitionName === MASCOT_VIEW_TRANSITION_NAME,
      );
    expect(owners()).toHaveLength(0);
    for (const peek of page.getByTestId('home-blob-peek').elements()) {
      const svg = peek.querySelector('svg');
      if (svg === null) throw new Error('the peeking blob drew no svg');
      await userEvent.click(svg, { force: true });
    }
    expect(page.getByTestId('home-blob-out').elements()).toHaveLength(3);
    const editor = page.getByTestId('revealing-editor').getByTestId('home-blob-out').element();
    expect(owners().map((owner) => editor.contains(owner))).toEqual([true]);
  });

  test('keeps Blob Run closed without an editor reveal callback', async () => {
    await reduceMotion();
    renderHome([], false, <CreateView scenario={scenario} />);
    await letOut();
    await rageClick(RAGE_STREAK_TO_REVEAL + 2, oneClock());
    expect(page.getByTestId('home-blob-run').query()).toBeNull();
  });

  test.each(['normal', 'reduced'])(
    'opens Blob Run by rapidly clicking the released mascot with %s motion',
    async (motion) => {
      if (motion === 'reduced') await reduceMotion();
      const open = vi.fn();
      renderHome([], false, <CreateView scenario={scenario} onRageStreak={open} />);
      await letOut();
      expect(open).not.toHaveBeenCalled();
      await rageClick(RAGE_STREAK_TO_REVEAL + 2, oneClock());
      expect(open).toHaveBeenCalledOnce();
    },
  );

  test('pulls out of the composer, follows the pointer, and falls when released', async () => {
    await page.viewport(1280, 900);
    onTestFinished(() => page.viewport(414, 896));
    const recentFiles =
      scenario === 'existing-repo' ? (
        <RecentFiles
          entries={[
            DocumentListEntrySchema.parse({
              documentPath: 'Field notes',
              path: 'Field notes.md',
              modified: '2026-01-01T00:00:00Z',
            }),
          ]}
        />
      ) : null;
    renderHome([], false, <CreateView scenario={scenario} recentFiles={recentFiles} />);
    const peek = page.getByTestId('home-blob-peek').element();
    let pointerId = -1;
    peek.addEventListener('pointerdown', (event) => {
      if (event instanceof PointerEvent) pointerId = event.pointerId;
    });
    const start = peek.getBoundingClientRect();
    const x = start.left + start.width / 2;
    let y = start.top + 1;
    while (y < start.bottom && !peek.contains(document.elementFromPoint(x, y))) y++;
    let down = false;
    onTestFinished(async () => {
      if (down) await mouse('mouseReleased', x - 160, y);
    });
    await mouse('mouseMoved', x, y, false);
    await mouse('mousePressed', x, y);
    down = true;
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
    const shell = page.getByTestId('home-blob-out').element();
    await expect.poll(() => shell.hasPointerCapture(pointerId)).toBe(true);
    const stage = shell.parentElement;
    if (stage === null) throw new Error('missing blob stage');
    const target =
      scenario === 'existing-repo'
        ? page.getByRole('link', { name: /Field notes/ }).element()
        : stage;
    const landing = target.getBoundingClientRect();
    const follow = async (left: number, top: number) => {
      await mouse('mouseMoved', left, top);
      await expect
        .poll(() => {
          const rect = shell.getBoundingClientRect();
          return Math.hypot(rect.left + rect.width / 2 - left, rect.top + rect.height / 2 - top);
        })
        .toBeLessThan(2);
      expect(shell.hasPointerCapture(pointerId)).toBe(true);
    };
    await follow(x - 260, 50);
    const dropX = Math.round(x - 160);
    const dropY = Math.round(landing.top - 80);
    await follow(dropX, dropY);
    const holdUntil = performance.now() + 150;
    while (performance.now() < holdUntil) await frames(1);
    expect(shell.hasPointerCapture(pointerId)).toBe(true);
    const held = shell.getBoundingClientRect();
    await mouse('mouseReleased', dropX, dropY);
    down = false;
    expect(shell.hasPointerCapture(pointerId)).toBe(false);
    await expect.poll(() => shell.getBoundingClientRect().top).toBeGreaterThan(held.top + 40);
    await expect.poll(() => shell.getBoundingClientRect().bottom).toBeCloseTo(landing.top, 1);
    const resting = shell.getBoundingClientRect();
    expect(resting.left + resting.width / 2).toBeGreaterThan(landing.left);
    expect(resting.left + resting.width / 2).toBeLessThan(landing.right);
  });

  test('respects reduced motion and can still be let out with a click', async () => {
    await reduceMotion();
    renderHome([], false, <CreateView scenario={scenario} />);
    const peek = page.getByTestId('home-blob-peek').element().firstElementChild;
    if (peek === null) throw new Error('the peeking blob has no body');
    expect(getComputedStyle(peek).cursor).not.toBe('grab');
    await letOut();
    expect(page.getByTestId('home-blob-out').element().style.transform).toBe('');
    await userEvent.click(page.getByRole('textbox', { name: 'Ask an agent' }));
    await expect.element(page.getByTestId('home-blob-peek')).toBeVisible();
    expect(page.getByTestId('home-blob-out').query()).toBeNull();
    expect(
      page.getByTestId('home-blob-peek').element().firstElementChild?.getAttribute('data-watching'),
    ).toBe('true');
  });
});
