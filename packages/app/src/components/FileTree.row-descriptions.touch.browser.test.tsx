import { DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { browserPoint, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  BRAIN,
  brain,
  type CloudBrainHost,
  closeCloudBrainWindow,
  docContext,
  fixture,
  issued,
  listedPages,
  openCloudBrainWindow,
  row,
  served,
  treeRoot,
} from './FileTree.row-descriptions.test-helper';

vi.mock('next-themes', () => ({
  useTheme: () => ({
    resolvedTheme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({ useDocumentContext: () => docContext }));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => listedPages() }));
const sidebar = vi.hoisted(() => ({ selections: 0 }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({
    notifySidebarFileSelected() {
      sidebar.selections++;
    },
  }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({ cancelHoverPrewarm() {}, scheduleHoverPrewarm() {} }));

withAppStylesheet();

let host: CloudBrainHost;

beforeEach(async () => {
  sidebar.selections = 0;
  host = await openCloudBrainWindow();
});

afterEach(closeCloudBrainWindow);

async function explanationOpen() {
  await expect.element(page.getByRole('tooltip')).toHaveAttribute('data-open');
}

async function finishTap(element: Element, whilePressed?: () => Promise<void>) {
  const release = new Promise((resolve) => {
    window.addEventListener('mouseup', resolve, { once: true, capture: true });
  });
  await tapElementCenter(element, whilePressed);
  await release;
}

test('on a touch screen a reduced-motion spinner stays still beside the row menu button, which opens the status', async () => {
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  onTestFinished(() => cdp().send('Emulation.setEmulatedMedia', { features: [] }));
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'asset', path: 'draft.pdf', assetExt: 'pdf', referencedBy: [], state: 'uploading' },
  ]);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const file = page.getByRole('treeitem', { name: 'draft.pdf, Uploading' });
  await expect.element(file).toBeVisible();
  await waitFor(() => expect(row('.env').checkVisibility()).toBe(true));
  const glyph = issued(
    file.element().querySelector<HTMLElement>('[data-ok-status-mark] > span') ?? undefined,
  );
  expect(glyph.getAnimations()).toHaveLength(0);
  expect(getComputedStyle(glyph).borderTopStyle).toBe('solid');
  const resting = glyph.getBoundingClientRect().right;
  const slot = issued(glyph.parentElement ?? undefined);
  const dots = issued(
    file.element().querySelector<HTMLElement>('[data-item-action-affordance]') ?? undefined,
  );
  expect(dots.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
  expect(resting).toBeLessThanOrEqual(dots.getBoundingClientRect().left);
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  const touches: string[] = [];
  slot.addEventListener('pointerdown', (event) => touches.push(event.pointerType), { once: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await tapElementCenter(glyph);
  await expect.poll(() => touches).toEqual(['touch']);
  await expect.poll(() => sidebar.selections).toBeGreaterThan(0);
  await act(async () => vi.advanceTimersByTimeAsync(200));
  const box = page.getByRole('dialog', { name: 'Uploading' });
  expect(box.query()).toBeNull();
  const coarseMoves: string[] = [];
  slot.addEventListener('pointermove', (event) => coarseMoves.push(event.pointerType), {
    once: true,
  });
  const slotBounds = slot.getBoundingClientRect();
  const onMark = browserPoint(
    slotBounds.left + slotBounds.width / 2,
    slotBounds.top + slotBounds.height / 2,
  );
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    pointerType: 'mouse',
    ...onMark,
  });
  expect(coarseMoves).toEqual(['mouse']);
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(200));
  vi.useRealTimers();
  await expect.element(box).toBeVisible();
  for (const type of ['mousePressed', 'mouseReleased'] as const) {
    await cdp().send('Input.dispatchMouseEvent', {
      type,
      button: 'left',
      clickCount: 1,
      pointerType: 'mouse',
      ...onMark,
    });
  }
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    pointerType: 'mouse',
    ...browserPoint(1, 1),
  });
  await expect.element(box).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(box).not.toBeInTheDocument();
  expect(glyph.getBoundingClientRect().right).toBe(resting);
  const selectionsBeforeMenu = sidebar.selections;
  await tapElementCenter(dots);
  const menu = await screen.findByRole('menu');
  expect(sidebar.selections).toBe(selectionsBeforeMenu);
  const group = within(menu).getByRole('group', { name: 'Uploading' });
  expect(group).toBe(menu.firstElementChild);
  expect(within(group).queryAllByRole('menuitem')).toHaveLength(0);
  expect(group.nextElementSibling?.getAttribute('role')).toBe('separator');
});

test('tapping an invalid name explains it without ending the rename', async () => {
  setBrowserBrainId(BRAIN);
  onTestFinished(() => setBrowserBrainId(null));
  expect(bindBrowserBrainPrincipal(brainPrincipalFor('editor', brain.account.accountId))).toBe(
    true,
  );
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));

  const file = page.getByRole('treeitem', { name: 'welcome.md', exact: true });
  await expect.element(file).toBeVisible();
  const dots = issued(file.element().querySelector('[data-item-action-affordance]') ?? undefined);
  await tapElementCenter(dots);
  await tapElementCenter(await screen.findByRole('menuitem', { name: 'Rename' }));
  const field = page.getByRole('textbox', { name: 'Rename welcome.md', exact: true });
  await field.fill('draft.');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  await waitFor(() =>
    expect(file.element().querySelector('[data-rename-feedback="error"]')).not.toBeNull(),
  );
  expect(page.getByRole('tooltip').query()).toBeNull();
  await finishTap(field.element(), explanationOpen);
  await explanationOpen();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Can’t end with a dot or space.');
  await expect.element(field).toHaveValue('draft.');
  const outside = page.getByRole('status', { name: 'connection' }).element();
  outside.addEventListener('mousedown', (event) => event.preventDefault(), { once: true });
  await finishTap(outside);
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await expect.element(field).toHaveValue('draft.');
  await finishTap(field.element(), explanationOpen);
  await explanationOpen();
  await field.fill('.private.md');
  await expect.element(field).not.toHaveAttribute('aria-description');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await act(async () => {
    await host.reader.change({ set: { 'files.showHidden': false } }, false);
    host.endpoint.sendEvent('settings');
  });
  await expect.element(field).toHaveAccessibleDescription(/hidden by default/);
  await waitFor(() =>
    expect(file.element().querySelector('[data-rename-feedback="warning"]')).not.toBeNull(),
  );
  expect(page.getByRole('tooltip').query()).toBeNull();
  await finishTap(field.element(), explanationOpen);
  await explanationOpen();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Will be hidden from this list.');
  await finishTap(page.getByRole('tooltip').element());
  await explanationOpen();
  expect(treeRoot().activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('.private.md');
  await act(async () => {
    await host.reader.change({ set: { 'files.showHidden': true } }, false);
    host.endpoint.sendEvent('settings');
  });
  await expect.element(field).not.toHaveAttribute('aria-description');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await expect.element(field).toHaveValue('.private.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
});
