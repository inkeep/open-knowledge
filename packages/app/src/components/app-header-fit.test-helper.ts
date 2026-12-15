import { APP_HEADER_HEIGHT_PX } from '@inkeep/openknowledge-core/constants/chrome';
import { msg } from '@lingui/core/macro';
import { fireEvent } from '@testing-library/react';
import { expect } from 'vitest';
import { page } from 'vitest/browser';
import {
  HEADER_INSTANCE_NAME,
  type HeaderLocale,
  type HeaderWindowOptions,
  openHeaderWindow,
} from './app-header-window.test-helper';
import { expectHeaderFont, type HeaderFont, loadHeaderFont } from './header-font.test-helper';

const brainName = 'brain';

const messages = {
  application: msg`Application`,
  workspaceSidebar: msg`Workspace sidebar`,
  back: msg`Back`,
  forward: msg`Forward`,
  search: msg`Search ${brainName}`,
  panels: msg`Panels`,
  editor: msg`Editor`,
  agents: msg`Agents`,
  terminal: msg`Terminal`,
  resources: msg`Resources`,
  moreActions: msg`More actions`,
  file: msg`File`,
  edit: msg`Edit`,
  view: msg`View`,
  window: msg`Window`,
  help: msg`Help`,
};

const catalogs = import.meta.glob<{ messages: Readonly<Record<string, unknown>> }>(
  '../locales/*/messages.json',
  { import: 'default' },
);

const CSS_PIXEL_ROUNDING = 1;
const MIN_TARGET_SIZE_PX = 24;

async function labelsFor(locale: HeaderLocale) {
  const read = catalogs[`../locales/${locale}/messages.json`];
  if (read === undefined) throw new Error(`Missing header catalog for ${locale}`);
  const { messages: catalog } = await read();
  return (label: keyof typeof messages) => {
    const { id, values = {} } = messages[label];
    const entry = catalog[id];
    if (!Array.isArray(entry) || entry.length === 0) {
      throw new Error(`Missing ${locale} label for ${label}`);
    }
    return entry
      .map((part) => {
        if (typeof part === 'string') return part;
        const value = Array.isArray(part) ? values[String(part[0])] : undefined;
        if (typeof value !== 'string')
          throw new Error(`Unformattable ${locale} label for ${label}`);
        return value;
      })
      .join('');
  };
}

function badgeName(badge: Element) {
  return badge.querySelector('[data-instance-badge-label]')?.textContent ?? null;
}

function badgeAnnouncement(badge: Element) {
  return badge.querySelector('.sr-only:not([data-instance-badge-label])')?.textContent ?? null;
}

function rectOf(element: Element) {
  const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
  return { top, bottom, left, right, width, height };
}

function clippingBox(from: Element, within: Element): DOMRect | null {
  for (let node: Element | null = from; node !== null; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== 'visible') return node.getBoundingClientRect();
    if (node === within) return null;
  }
  return null;
}

function visibleLines(element: HTMLElement) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const lines = new Set<number>();
  const range = document.createRange();
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!node.textContent?.trim() || node.parentElement === null) continue;
    const style = getComputedStyle(node.parentElement);
    if (style.clipPath !== 'none' || style.getPropertyValue('clip') !== 'auto') continue;
    range.selectNodeContents(node);
    const clip = clippingBox(node.parentElement, element);
    for (const rect of range.getClientRects()) {
      if (rect.width <= 0) continue;
      if (clip !== null && (rect.top >= clip.bottom || rect.bottom <= clip.top)) continue;
      lines.add(Math.round(rect.top));
    }
  }
  return lines.size;
}

function measureHeader(header: HTMLElement, platform: HeaderWindowOptions['platform']) {
  const row = rectOf(header);
  const reserveSide = platform === 'darwin' ? 'left' : 'right';
  const reserve = Number.parseFloat(
    getComputedStyle(header).getPropertyValue(`--ok-titlebar-reserve-${reserveSide}`),
  );
  const controls = Array.from(
    header.querySelectorAll<HTMLElement>(
      'button, a[href], [role="menuitem"], [data-testid$="-badge"], [data-testid="header-pane-divider"]',
    ),
  )
    .filter((element) => element.checkVisibility())
    .map((element) => ({
      element,
      name: element.getAttribute('aria-label') || element.textContent?.trim() || element.tagName,
      rect: rectOf(element),
    }));
  expect(controls.length, 'visible controls in the application header').toBeGreaterThan(0);
  const outsideRow: string[] = [];
  const overlapping: string[] = [];
  const underReserve: string[] = [];
  const wrapped: string[] = [];
  const offCentre: string[] = [];
  const clipped: string[] = [];
  let minimumClearance = Number.POSITIVE_INFINITY;
  for (const [index, control] of controls.entries()) {
    const { element, name, rect } = control;
    if (
      rect.top < row.top - CSS_PIXEL_ROUNDING ||
      rect.bottom > row.bottom + CSS_PIXEL_ROUNDING ||
      rect.left < row.left - CSS_PIXEL_ROUNDING ||
      rect.right > row.right + CSS_PIXEL_ROUNDING
    ) {
      outsideRow.push(name);
    }
    if (visibleLines(element) > 1) wrapped.push(name);
    if (Math.abs((rect.top + rect.bottom - row.top - row.bottom) / 2) > CSS_PIXEL_ROUNDING) {
      offCentre.push(name);
    }
    const centre = document.elementFromPoint(
      (rect.left + rect.right) / 2,
      (rect.top + rect.bottom) / 2,
    );
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      (!element.matches(':disabled') && !element.contains(centre))
    ) {
      clipped.push(name);
    }
    const clearance =
      reserveSide === 'left' ? rect.left - row.left - reserve : row.right - reserve - rect.right;
    minimumClearance = Math.min(minimumClearance, clearance);
    if (clearance < -CSS_PIXEL_ROUNDING) underReserve.push(name);
    for (const other of controls.slice(index + 1)) {
      if (element.contains(other.element) || other.element.contains(element)) continue;
      const horizontal =
        Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left);
      const vertical =
        Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top);
      if (horizontal > CSS_PIXEL_ROUNDING && vertical > CSS_PIXEL_ROUNDING) {
        overlapping.push(`${name} overlaps ${other.name}`);
      }
    }
  }
  return {
    row,
    reserve,
    clearance: minimumClearance,
    outsideRow,
    overlapping,
    underReserve,
    wrapped,
    offCentre,
    clipped,
  };
}

function searchLabelShown(search: Element, name: string): boolean {
  const text = Array.from(search.querySelectorAll('span')).find(
    (span) => span.textContent === name,
  );
  const row = text?.parentElement;
  if (text === undefined || row == null) throw new Error('The search bar shows no label');
  const shown = text.getBoundingClientRect();
  const visible = row.getBoundingClientRect();
  return shown.width > 0 && shown.top >= visible.top && shown.bottom <= visible.bottom;
}

async function localizedHeader(options: HeaderWindowOptions) {
  const [label, englishLabel] = await Promise.all([labelsFor(options.locale), labelsFor('en')]);
  const banner = page.getByRole('banner', { name: label('application'), exact: true });
  const button = (name: keyof typeof messages) =>
    banner.getByRole('button', { name: label(name), exact: true });
  const barButtons = (['workspaceSidebar', 'back', 'forward', 'search'] as const).map(button);
  const panes = banner.getByRole('group', { name: label('panels'), exact: true });
  const paneButtons = (['editor', 'terminal', 'agents'] as const).map((key) =>
    panes.getByRole('button', { name: label(key), exact: true }),
  );
  const windowsMenu = banner.getByRole('menubar');
  const menuItems =
    options.platform === 'darwin'
      ? []
      : (['file', 'edit', 'view', 'terminal', 'window', 'help'] as const).map((key) =>
          windowsMenu.getByRole('menuitem', { name: label(key), exact: true }),
        );
  const moreActions = button('moreActions');
  const panel = page.getByRole('dialog', { name: label('moreActions'), exact: true });
  return {
    label,
    englishLabel,
    banner,
    barButtons,
    panes,
    paneButtons,
    windowsMenu,
    menuItems,
    moreActions,
    panel,
  };
}

async function expectHeaderLanguage(locale: HeaderLocale) {
  if (locale === 'pseudo') return;

  await expect
    .poll(() => ({
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
    }))
    .toEqual({ lang: locale, dir: locale === 'ar' ? 'rtl' : 'ltr' });
}

function expectHeaderActionNames(
  locale: HeaderLocale,
  { label, englishLabel, banner, panel }: Awaited<ReturnType<typeof localizedHeader>>,
  requireVisible: boolean,
) {
  const actionInHeaderOrPanel = (name: string) =>
    banner
      .getByRole('button', { name, exact: true })
      .or(panel.getByRole('button', { name, exact: true }));
  const name = label('resources');
  const englishName = englishLabel('resources');
  const buttons = actionInHeaderOrPanel(name);
  const matches = (
    name === englishName ? buttons : buttons.or(actionInHeaderOrPanel(englishName))
  ).elements();
  expect(matches, `${locale} has one ${name} button in the header or More actions`).toHaveLength(1);
  const [control] = matches;
  if (requireVisible) expect(control).toBeVisible();
  expect(control).toHaveAccessibleName(name);
}

export async function expectHeaderNamesAndLanguage(options: HeaderWindowOptions) {
  await openHeaderWindow(options);
  const header = await localizedHeader(options);
  await expect.element(header.banner).toBeInTheDocument();
  await expectHeaderLanguage(options.locale);
  for (const control of [...header.barButtons, ...header.paneButtons, ...header.menuItems]) {
    await expect.element(control).toBeInTheDocument();
  }
  const trigger = header.banner.getByTestId('header-overflow-actions-trigger').query();
  if (trigger !== null) {
    expect(trigger).toHaveAccessibleName(header.label('moreActions'));
    fireEvent.click(trigger);
    await expect.element(header.panel).toBeInTheDocument();
  }
  expectHeaderActionNames(options.locale, header, false);
}

export async function expectMenuTargetSizes(options: HeaderWindowOptions) {
  await openHeaderWindow(options);
  const { windowsMenu, menuItems } = await localizedHeader(options);
  for (const item of menuItems) await expect.element(item).toBeVisible();
  const items = windowsMenu.getByRole('menuitem').elements();
  expect(items.length, 'drawn menu bar items').toBeGreaterThan(0);
  for (const item of items) {
    const { width, height } = item.getBoundingClientRect();
    expect(width, `${item.textContent} menu width`).toBeGreaterThanOrEqual(MIN_TARGET_SIZE_PX);
    expect(height, `${item.textContent} menu height`).toBeGreaterThanOrEqual(MIN_TARGET_SIZE_PX);
  }
}

const SETTLED_FRAMES = 6;
const MAX_SETTLE_FRAMES = 120;

async function measureSettledHeader(
  header: HTMLElement,
  platform: HeaderWindowOptions['platform'],
): Promise<ReturnType<typeof measureHeader>> {
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  let reading = measureHeader(header, platform);
  let lastChange: { frame: number; from: typeof reading; to: typeof reading } | undefined;
  let unchanged = 0;
  for (let frame = 0; frame < MAX_SETTLE_FRAMES && unchanged < SETTLED_FRAMES; frame++) {
    await nextFrame();
    const next = measureHeader(header, platform);
    if (JSON.stringify(next) === JSON.stringify(reading)) unchanged += 1;
    else {
      unchanged = 0;
      lastChange = { frame: frame + 1, from: reading, to: next };
    }
    reading = next;
  }
  if (unchanged < SETTLED_FRAMES) {
    throw new Error(
      `the header did not hold one layout for ${SETTLED_FRAMES} frames within ${MAX_SETTLE_FRAMES} frames; last change: ${JSON.stringify(lastChange)}`,
    );
  }
  return reading;
}

export async function expectHeaderFits(options: HeaderWindowOptions, font?: HeaderFont) {
  if (font !== undefined) await loadHeaderFont(font);
  const viewport = await openHeaderWindow(options);
  expect({ width: innerWidth, height: innerHeight }).toEqual(viewport);
  const localized = await localizedHeader(options);
  const {
    label,
    banner,
    barButtons,
    panes,
    paneButtons,
    windowsMenu,
    menuItems,
    moreActions,
    panel,
  } = localized;

  await expect.element(banner).toBeVisible();
  await expectHeaderLanguage(options.locale);
  for (const control of [...barButtons, ...paneButtons]) {
    await expect.element(control).toBeVisible();
  }
  await expect.element(banner.getByTestId('header-pane-divider')).toBeVisible();
  for (const item of menuItems) {
    await expect.element(item).toBeVisible();
  }

  const instanceBadge = banner.getByTestId('instance-badge');
  const instanceName = options.instance?.label ?? (options.beta ? HEADER_INSTANCE_NAME : null);
  if (instanceName !== null) {
    await expect
      .poll(() => instanceBadge.query() !== null || moreActions.query() !== null, {
        message: 'the instance badge is in the header or behind More actions',
      })
      .toBe(true);
  }
  const header = banner.element();
  if (!(header instanceof HTMLElement)) throw new Error('The application header is missing');
  await document.fonts.ready;
  const fontWidths =
    font === undefined
      ? undefined
      : await expectHeaderFont(font, windowsMenu.getByRole('menuitem').elements());
  await expect
    .poll(
      () => {
        const {
          outsideRow,
          clipped,
          overlapping,
          wrapped,
          offCentre,
          underReserve,
          clearance,
          reserve,
        } = measureHeader(header, options.platform);
        return {
          outsideRow,
          clipped,
          overlapping,
          wrapped,
          offCentre,
          underReserve:
            underReserve.length === 0 ? [] : { controls: underReserve, clearance, reserve },
        };
      },
      { message: 'the header settles with every control in its place' },
    )
    .toEqual({
      outsideRow: [],
      clipped: [],
      overlapping: [],
      wrapped: [],
      offCentre: [],
      underReserve: [],
    });
  const fit = await measureSettledHeader(header, options.platform);
  if (fontWidths !== undefined) {
    console.info(
      `[desktop-header-fit ${options.locale}] ${JSON.stringify({
        viewport: { width: innerWidth, height: innerHeight },
        rowHeight: fit.row.height,
        reserve: fit.reserve,
        clearance: fit.clearance,
        fontWidths,
      })}`,
    );
  }

  expect(Math.abs(fit.row.top), 'header begins at the top of the renderer').toBeLessThanOrEqual(
    CSS_PIXEL_ROUNDING,
  );
  expect(Math.abs(fit.row.left), 'header starts at the left of the renderer').toBeLessThanOrEqual(
    CSS_PIXEL_ROUNDING,
  );
  expect(
    Math.abs(fit.row.right - innerWidth),
    'header ends at the right of the renderer',
  ).toBeLessThanOrEqual(CSS_PIXEL_ROUNDING);
  expect(
    Math.abs(fit.row.height - APP_HEADER_HEIGHT_PX),
    'the application header is one row high',
  ).toBeLessThanOrEqual(CSS_PIXEL_ROUNDING);
  expect(fit.reserve, 'the native side has a positive renderer reserve').toBeGreaterThan(0);
  expect(fit.outsideRow, 'all controls stay within the header row').toEqual([]);
  expect(fit.clipped, 'header controls are visible and enabled controls are unobstructed').toEqual(
    [],
  );
  expect(fit.overlapping, 'header controls have no overlap').toEqual([]);
  expect(fit.wrapped, 'visible header labels stay on one line').toEqual([]);
  expect(fit.offCentre, 'controls share the same row midpoint').toEqual([]);
  expect(
    fit.underReserve,
    `header controls leave the window buttons their space (${fit.clearance}px clearance with a ${fit.reserve}px reserve)`,
  ).toEqual([]);

  const folded = moreActions.query() !== null;
  expect(
    folded || searchLabelShown(barButtons[3].element(), label('search')),
    'the trailing group folds before the search bar drops its label',
  ).toBe(true);

  if (folded) {
    await moreActions.click();
    await expect.element(panel).toBeVisible();
  }
  expectHeaderActionNames(options.locale, localized, true);

  const foldedBadge = panel.getByTestId('instance-badge');
  if (instanceName === null) {
    expect(instanceBadge.query()).toBeNull();
    expect(foldedBadge.query()).toBeNull();
    return;
  }
  if (folded && options.platform !== 'darwin') {
    await expect.element(foldedBadge).toBeVisible();
    expect(badgeName(foldedBadge.element())).toBe(instanceName);
    expect(badgeAnnouncement(foldedBadge.element())).toContain(instanceName);
    expect(instanceBadge.query()).toBeNull();
    await expect.element(panes).toBeVisible();
    expect(panel.getByRole('group', { name: label('panels'), exact: true }).query()).toBeNull();
  } else {
    await expect.element(instanceBadge).toBeVisible();
    expect(badgeName(instanceBadge.element())).toBe(instanceName);
    expect(badgeAnnouncement(instanceBadge.element())).toContain(instanceName);
    expect(foldedBadge.query()).toBeNull();
  }
}
