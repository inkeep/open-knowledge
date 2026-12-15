import type { Page } from '@playwright/test';

export type WindowControls =
  | { readonly corner: 'top-left'; readonly offset: number; readonly width: number }
  | { readonly corner: 'top-right'; readonly width: number };

export async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

export interface HeaderFit {
  readonly top: number;
  readonly height: number;
  readonly controls: number;
  readonly outsideRow: readonly string[];
  readonly overlapping: readonly string[];
  readonly underWindowControls: readonly string[];
  readonly layout: string;
}

async function probeHeaderFit(
  page: Page,
  windowControls: WindowControls | null,
): Promise<HeaderFit> {
  return await page.evaluate((corner) => {
    const header = document.querySelector('header[data-app-header]');
    if (!(header instanceof HTMLElement)) throw new Error('header fit: the app header is missing');
    const box = header.getBoundingClientRect();
    const cornerRect =
      corner === null
        ? null
        : corner.corner === 'top-left'
          ? { left: corner.offset, right: corner.offset + corner.width }
          : { left: window.innerWidth - corner.width, right: window.innerWidth };
    const labelOf = (el: Element) =>
      el.getAttribute('aria-label') ??
      el.getAttribute('data-testid') ??
      (el.textContent?.trim() || el.tagName);
    const controls = Array.from(
      header.querySelectorAll(
        'button, a, [data-testid$="-badge"], [data-testid="header-pane-divider"]',
      ),
    ).filter((el): el is HTMLElement => el instanceof HTMLElement && el.checkVisibility());
    const rects = controls.map((el) => el.getBoundingClientRect());
    const stacks = controls.map((el) => el.closest('[data-slot="presence-bar"]'));
    const outsideRow: string[] = [];
    const underWindowControls: string[] = [];
    const overlapping: string[] = [];
    controls.forEach((el, i) => {
      const r = rects[i];
      if (r === undefined) return;
      if (r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5) outsideRow.push(labelOf(el));
      if (
        cornerRect !== null &&
        r.left < cornerRect.right - 0.5 &&
        r.right > cornerRect.left + 0.5 &&
        r.top < box.bottom
      ) {
        underWindowControls.push(labelOf(el));
      }
      controls.forEach((other, j) => {
        const o = rects[j];
        if (j <= i || o === undefined || el.contains(other) || other.contains(el)) return;
        if (stacks[i] !== null && stacks[i] === stacks[j]) return;
        if (
          r.left < o.right - 0.5 &&
          o.left < r.right - 0.5 &&
          r.top < o.bottom - 0.5 &&
          o.top < r.bottom - 0.5
        ) {
          overlapping.push(`${labelOf(el)} | ${labelOf(other)}`);
        }
      });
    });
    return {
      top: box.top,
      height: box.height,
      controls: controls.length,
      outsideRow,
      overlapping,
      underWindowControls,
      layout: controls
        .map((el, i) => `${labelOf(el)}@${Math.round(rects[i]?.left ?? -1)}`)
        .join(','),
    };
  }, windowControls);
}

export async function settledHeaderFit(
  page: Page,
  windowControls: WindowControls | null,
): Promise<HeaderFit> {
  await page.evaluate(() => document.fonts.ready);
  await settleFrames(page);
  let fit = await probeHeaderFit(page, windowControls);
  for (let pass = 0; pass < 20; pass += 1) {
    await settleFrames(page);
    const next = await probeHeaderFit(page, windowControls);
    if (next.layout === fit.layout) return next;
    fit = next;
  }
  throw new Error(`header fit: the header layout never settled (last: ${fit.layout})`);
}
