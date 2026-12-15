import type { Page } from '@playwright/test';
import {
  expect,
  runPaletteCommand,
  stubAgentCatalog,
  test,
  threadRosterDelivered,
} from './_helpers';

const BOOT_TIMEOUT_MS = 30_000;
const AGENTS_PANEL_MOUNT = '[data-agents-panel-mount]';
const HISTORY_SURFACE = '[data-testid="agent-thread-history-surface"]';
const SESSION_SURFACE = '[data-testid="agent-panel-session-surface"]';
const TAB_ROW = `${AGENTS_PANEL_MOUNT} [data-terminal-tab-row]`;

async function openAgentsWithThread(page: Page): Promise<void> {
  await stubAgentCatalog(page);
  await page.setViewportSize({ width: 2200, height: 1000 });
  const roster = threadRosterDelivered(page);
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.__acpThreadHarness), null, {
    timeout: BOOT_TIMEOUT_MS,
  });
  await roster;
  await page.evaluate(() => {
    const harness = window.__acpThreadHarness;
    if (harness === undefined) throw new Error('ACP thread harness is not installed');
    harness.openThread({
      agent: { id: 'history-side', name: 'Side Agent', source: 'registry' },
      title: 'Side conversation',
    });
  });
  await expect(page.locator(AGENTS_PANEL_MOUNT)).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
}

function historyToggle(page: Page) {
  return page.locator(AGENTS_PANEL_MOUNT).getByTestId('agent-thread-history');
}

async function openHistory(page: Page): Promise<void> {
  const toggle = historyToggle(page);
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator(HISTORY_SURFACE)).toBeVisible();
}

async function historySide(page: Page): Promise<'left' | 'right' | 'unsettled'> {
  const [history, session, toggle, row] = await Promise.all([
    page.locator(HISTORY_SURFACE).boundingBox(),
    page.locator(SESSION_SURFACE).boundingBox(),
    historyToggle(page).boundingBox(),
    page.locator(TAB_ROW).boundingBox(),
  ]);
  if (history == null || session == null || toggle == null || row == null) return 'unsettled';
  const toggleNearStart = toggle.x - row.x < row.x + row.width - (toggle.x + toggle.width);
  if (history.x + history.width <= session.x + 1 && toggleNearStart) return 'left';
  if (history.x >= session.x + session.width - 1 && !toggleNearStart) return 'right';
  return 'unsettled';
}

async function expectHistory(page: Page, side: 'left' | 'right'): Promise<void> {
  await expect.poll(() => historySide(page), { timeout: BOOT_TIMEOUT_MS }).toBe(side);
}

async function expectPaletteOffersOnly(
  page: Page,
  offered: string,
  withheld: string,
): Promise<void> {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('[data-slot="command-input"]');
  await expect(input).toBeFocused();
  await input.fill('move chat history');
  await expect(page.getByTestId(`command-palette-${offered}`)).toBeVisible();
  await expect(page.getByTestId(`command-palette-${withheld}`)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-slot="command-list"]')).toBeHidden();
}

test.describe('the chat history side', () => {
  test('the palette offers only the move to the other side, and moving docked chat history and its button to the left of the conversation survives a reload', async ({
    page,
  }) => {
    await openAgentsWithThread(page);
    await openHistory(page);
    await expectHistory(page, 'right');
    await expectPaletteOffersOnly(page, 'move-chat-history-left', 'move-chat-history-right');

    await runPaletteCommand(page, 'move chat history left', 'move-chat-history-left');
    await openHistory(page);
    await expectHistory(page, 'left');

    await page.reload();
    await page.waitForFunction(() => Boolean(window.__acpThreadHarness), null, {
      timeout: BOOT_TIMEOUT_MS,
    });
    const agents = page.getByTestId('header-pane-button-agents');
    if ((await agents.getAttribute('aria-pressed')) !== 'true') await agents.click();
    await openHistory(page);
    await expectHistory(page, 'left');
    await expectPaletteOffersOnly(page, 'move-chat-history-right', 'move-chat-history-left');
  });

  test('right-clicking an empty part of the Agents tab strip moves chat history to the other side', async ({
    page,
  }) => {
    await openAgentsWithThread(page);
    await openHistory(page);
    await expectHistory(page, 'right');

    const row = await page.locator(TAB_ROW).boundingBox();
    if (row === null) throw new Error('the Agents tab strip has no layout box');
    await page.mouse.click(row.x + row.width * 0.6, row.y + row.height / 2, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Move chat history to the left' }).click();
    await openHistory(page);
    await expectHistory(page, 'left');
  });

  test('choosing the move from the keyboard leaves focus on the Chat history button at its new end', async ({
    page,
  }) => {
    await openAgentsWithThread(page);
    await openHistory(page);
    await expectHistory(page, 'right');

    await historyToggle(page).focus();
    await page.keyboard.press('Shift+F10');
    const move = page.getByRole('menuitem', { name: 'Move chat history to the left' });
    await expect(move).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(historyToggle(page)).toBeFocused();
    await openHistory(page);
    await expectHistory(page, 'left');
  });
});

async function openHistoryWithThreads(page: Page): Promise<[string, string]> {
  await openAgentsWithThread(page);
  const ids = await page.evaluate(() => {
    const harness = window.__acpThreadHarness;
    if (harness === undefined) throw new Error('ACP thread harness is not installed');
    return ['Alpha focus chat', 'Bravo focus chat'].map((title) =>
      harness.openThread({
        agent: { id: 'history-focus', name: 'Focus Agent', source: 'registry' },
        title,
      }),
    );
  });
  await openHistory(page);
  for (const id of ids) await expect(historyRow(page, id)).toBeVisible();
  return [ids[0], ids[1]];
}

function historyRow(page: Page, threadId: string) {
  return page.locator(HISTORY_SURFACE).getByTestId(`agent-thread-history-open-${threadId}`);
}

async function tabTo(page: Page, row: ReturnType<typeof historyRow>): Promise<void> {
  for (let presses = 0; presses < 12; presses += 1) {
    if (await row.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(row).toBeFocused();
}

type Edge = 'top' | 'right' | 'bottom' | 'left';

function focusRing(row: ReturnType<typeof historyRow>) {
  return row.evaluate((element) => {
    const hasInk = (color: string) => {
      const context = new OffscreenCanvas(1, 1).getContext('2d');
      if (context === null) throw new Error('no canvas');
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3] > 0;
    };
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    let extent = 0;
    for (const layer of style.boxShadow === 'none' ? [] : style.boxShadow.split(/,(?![^()]*\))/)) {
      const color = layer
        .replace(/-?(?:\d*\.)?\d+px/g, '')
        .replace(/\binset\b/g, '')
        .trim();
      if (layer.includes('inset') || !hasInk(color)) continue;
      const [, , blur = 0, spread = 0] = Array.from(layer.matchAll(/(-?(?:\d*\.)?\d+)px/g), (m) =>
        Number(m[1]),
      );
      extent = Math.max(extent, blur + spread);
    }
    if (style.outlineStyle !== 'none' && hasInk(style.outlineColor)) {
      extent = Math.max(
        extent,
        Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset),
      );
    }
    const ink = {
      left: rect.left - extent,
      right: rect.right + extent,
      top: rect.top - extent,
      bottom: rect.bottom + extent,
    };
    const clipped: string[] = [];
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      const parentStyle = getComputedStyle(parent);
      const clipX = parentStyle.overflowX !== 'visible';
      const clipY = parentStyle.overflowY !== 'visible';
      if (!clipX && !clipY) continue;
      const box = parent.getBoundingClientRect();
      const edges = [
        clipX && ink.left < box.left ? 'left' : null,
        clipX && ink.right > box.right ? 'right' : null,
        clipY && ink.top < box.top ? 'top' : null,
        clipY && ink.bottom > box.bottom ? 'bottom' : null,
      ].filter((edge) => edge !== null);
      if (edges.length > 0)
        clipped.push(`${parent.tagName.toLowerCase()} clips ${edges.join(', ')}`);
    }
    const points: Record<Edge, { x: number; y: number }> = {
      top: { x: rect.x + rect.width / 2, y: (rect.top + ink.top) / 2 },
      right: { x: (rect.right + ink.right) / 2, y: rect.y + rect.height / 2 },
      bottom: { x: rect.x + rect.width / 2, y: (rect.bottom + ink.bottom) / 2 },
      left: { x: (rect.left + ink.left) / 2, y: rect.y + rect.height / 2 },
    };
    return { extent, clipped, points };
  });
}

async function pixelAt(page: Page, point: { x: number; y: number }): Promise<string> {
  const shot = await page.screenshot({
    clip: { x: Math.floor(point.x), y: Math.floor(point.y), width: 1, height: 1 },
  });
  return shot.toString('base64');
}

test.describe('chat history row focus', () => {
  test('in forced colors, a chat history row has no outline until keyboard focus gives it one', async ({
    page,
  }) => {
    const [alpha] = await openHistoryWithThreads(page);
    await page.emulateMedia({ forcedColors: 'active' });
    const row = historyRow(page, alpha);
    const outline = () =>
      row.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) === 0
          ? null
          : `${style.outlineStyle} ${style.outlineWidth}`;
      });
    await expect.poll(outline).toBeNull();
    await tabTo(page, row);
    await expect.poll(outline).not.toBeNull();
  });

  test('a keyboard-focused chat history row paints its focus ring on every side beside a selected and hovered row', async ({
    page,
  }) => {
    const [alpha, bravo] = await openHistoryWithThreads(page);
    const target = historyRow(page, alpha);
    const neighbor = historyRow(page, bravo);
    await neighbor.click();
    await expect(neighbor).toHaveAttribute('aria-current', 'true');
    await neighbor.hover();
    const sides: Edge[] = ['top', 'right', 'bottom', 'left'];
    await tabTo(page, target);
    await neighbor.hover();
    await expect.poll(async () => (await focusRing(target)).extent).toBeGreaterThan(0);
    const ring = await focusRing(target);
    expect(ring.clipped, 'no ancestor clips the focus ring').toEqual([]);
    await page.keyboard.press('Shift+Tab');
    await expect(target).not.toBeFocused();
    await neighbor.hover();
    const before = await Promise.all(sides.map((side) => pixelAt(page, ring.points[side])));
    await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    await neighbor.hover();
    const after = await Promise.all(sides.map((side) => pixelAt(page, ring.points[side])));
    sides.forEach((side, index) => {
      expect(after[index], `the focus ring paints its ${side} edge`).not.toBe(before[index]);
    });
  });
});
