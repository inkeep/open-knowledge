import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { installWindowControlsReserve } from '@/lib/window-controls-reserve';
import { editorWindowMinSize } from '../../../desktop/src/main/window-min-size.ts';
import { CAPTION_WIDTH, openHeaderWindow } from './app-header-window.test-helper';
import {
  BENGALI_HEADER_FONT,
  expectHeaderFont,
  loadHeaderFont,
  platformFontsOf,
} from './header-font.test-helper';

class WindowControlsOverlay extends EventTarget {
  visible = true;
  area: DOMRect;
  constructor(width: number) {
    super();
    this.area = new DOMRect(0, 0, width, 44);
  }
  getTitlebarAreaRect() {
    return this.area;
  }
}

test('the pane buttons move clear of Linux window controls whose geometry arrives after the header lays out', async () => {
  const { width } = editorWindowMinSize('linux');
  const overlay = new WindowControlsOverlay(width);
  Object.defineProperty(navigator, 'windowControlsOverlay', { configurable: true, value: overlay });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, 'windowControlsOverlay');
  });
  onTestFinished(installWindowControlsReserve());
  await openHeaderWindow({ platform: 'linux', locale: 'en', captionReserve: 'synced' });
  const panels = page.getByRole('group', { name: 'Panels', exact: true });
  await expect.element(panels).toBeVisible();
  const paneButtonsPast = (edge: number) =>
    [...panels.element().querySelectorAll('button')]
      .filter((button) => button.getBoundingClientRect().right > edge + 0.5)
      .map((button) => button.getAttribute('aria-label'));
  const controlsEdge = width - CAPTION_WIDTH.linux;
  expect(
    paneButtonsPast(controlsEdge),
    'before the window controls report their size, the pane buttons sit where the controls will be',
  ).not.toEqual([]);

  overlay.area = new DOMRect(0, 0, controlsEdge, 44);
  overlay.dispatchEvent(new Event('geometrychange'));

  expect(paneButtonsPast(controlsEdge)).toEqual([]);
});

async function untilHeaderQuiet(
  quietMs: number,
  deadline = Number.POSITIVE_INFINITY,
): Promise<void> {
  const timeout = Math.min(15_000, Math.floor(deadline - performance.now()));
  if (timeout <= 0) throw new Error('not started: the case deadline leaves no time to wait');
  const header = document.querySelector('header[data-app-header]');
  if (header === null) throw new Error('the app header is not rendered');
  let lastChange = performance.now();
  const observer = new MutationObserver(() => {
    lastChange = performance.now();
  });
  observer.observe(header, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  try {
    await expect.poll(() => performance.now() - lastChange >= quietMs, { timeout }).toBe(true);
  } finally {
    observer.disconnect();
  }
}

async function refitHeader(width: number, height: number, deadline: number): Promise<void> {
  await page.viewport(width - 1, height);
  await untilHeaderQuiet(500, deadline);
  await page.viewport(width, height);
  await untilHeaderQuiet(1000, deadline);
}

const FAILURE_REPORT_RESERVE_MS = 1_000;

const NATIVE_INSTANCE = { label: 'Cloud · electron-userdata', appVersion: '0.0.0-unknown' };

test.for([
  { name: 'the native English header', locale: 'en', beta: false, font: null },
  { name: 'a wider Bengali beta header', locale: 'bn', beta: true, font: BENGALI_HEADER_FONT },
  { name: 'a wider Polish beta header', locale: 'pl', beta: true, font: null },
] as const)(
  '$name keeps its pane buttons clear of window controls that report after it settles',
  async ({ locale, beta, font }, { task }) => {
    const caseStarted = performance.now();
    const { width, height } = editorWindowMinSize('linux');
    if (font !== null) await loadHeaderFont(font);
    const overlay = new WindowControlsOverlay(width);
    Object.defineProperty(navigator, 'windowControlsOverlay', {
      configurable: true,
      value: overlay,
    });
    onTestFinished(() => {
      Reflect.deleteProperty(navigator, 'windowControlsOverlay');
    });
    onTestFinished(installWindowControlsReserve());
    await openHeaderWindow({
      platform: 'linux',
      locale,
      beta,
      captionReserve: 'synced',
      instance: NATIVE_INSTANCE,
    });
    const paneButtonsPast = (edge: number) =>
      [...document.querySelectorAll('[data-testid^="header-pane-button-"]')]
        .filter((button) => button.getBoundingClientRect().right > edge + 0.5)
        .map((button) => button.getAttribute('data-testid'));
    const controlsEdge = width - CAPTION_WIDTH.linux;
    await expect
      .poll(() => paneButtonsPast(controlsEdge), {
        message:
          'before the window controls report their size, the pane buttons sit where the controls will be',
      })
      .not.toEqual([]);
    await untilHeaderQuiet(1000);
    if (font !== null)
      await expectHeaderFont(font, [
        ...document.querySelectorAll('header[data-app-header] [role="menuitem"]'),
      ]);
    expect(
      paneButtonsPast(controlsEdge),
      'once the header is quiet and before the window controls report their size, a pane button still sits where the controls will be',
    ).not.toEqual([]);

    overlay.area = new DOMRect(0, 0, controlsEdge, 44);
    overlay.dispatchEvent(new Event('geometrychange'));

    await expect
      .poll(() => paneButtonsPast(controlsEdge))
      .toEqual([])
      .catch(async (error: unknown) => {
        const header = document.querySelector<HTMLElement>('header[data-app-header]');
        const paneRights = () =>
          [...document.querySelectorAll('[data-testid^="header-pane-button-"]')].map((button) =>
            Math.round(button.getBoundingClientRect().right),
          );
        const menuItems = [...(header?.querySelectorAll('[role="menuitem"]') ?? [])];
        const menuFonts = await platformFontsOf(menuItems).then(
          (readings) =>
            readings.map(({ element, fonts }) => [
              element.textContent,
              fonts.map(({ familyName, glyphCount }) => `${familyName}:${glyphCount}`),
            ]),
          (readError: unknown) => ({ readError: String(readError) }),
        );
        const atFailure = {
          paneRights: paneRights(),
          folded:
            document.querySelector('[data-testid="header-overflow-actions-trigger"]') !== null,
          scrollWidth: header?.scrollWidth,
          clientWidth: header?.clientWidth,
          menuFonts,
          menuLabelWidths: menuItems.map((item) => [
            item.textContent,
            Math.round(item.getBoundingClientRect().width),
          ]),
        };
        const paneRightsAfterForcedRefit = await refitHeader(
          width,
          height,
          caseStarted + task.timeout - FAILURE_REPORT_RESERVE_MS,
        ).then(paneRights, (refitError: unknown) => ({ refitError: String(refitError) }));
        throw new Error(
          `the pane buttons stayed past the window controls: ${JSON.stringify({ ...atFailure, paneRightsAfterForcedRefit })}`,
          { cause: error },
        );
      });
    if (font !== null)
      await expectHeaderFont(font, [
        ...document.querySelectorAll('header[data-app-header] [role="menuitem"]'),
      ]);
  },
);
