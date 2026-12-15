import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { deepActiveElement } from '@/lib/focus-return';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { readIn } from './local-brain-page.test-helper';
import {
  sidebarBrainMenuButton,
  sidebarBrainNames,
  sidebarBrainRow,
  sidebarBrainRowLocator,
} from './shell-brain-tree.test-helper';
import { shellQueries } from './shell-data';

beforeEach(async () => {
  await page.viewport(1280, 800);
  await commands.parkPointerOutsideViewport();
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const SHORT_NAME = 'Wiki';
const LONGER_NAMES = [
  'Transport memory stress',
  'Architecture ceiling stress',
  'Architecture ceiling stress for transport memory under sustained load',
];

afterEach(cleanupCloudWeb);

function sharedIconBox(name: string): DOMRect {
  const icon = sidebarBrainRow(name).querySelector('[data-item-section="decoration"] svg');
  if (icon === null) throw new Error(`no shared icon on "${name}"`);
  return icon.getBoundingClientRect();
}

function expectMenuButtonOver(row: HTMLElement) {
  const button = sidebarBrainMenuButton().getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const middle = (button.top + button.bottom) / 2;
  expect(middle).toBeGreaterThan(box.top);
  expect(middle).toBeLessThan(box.bottom);
}

async function closeMenuWithEscapeBackTo(row: HTMLElement) {
  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  await waitFor(() => expect(row.matches(':focus')).toBe(true));
}

function nameBox(name: string): DOMRect {
  const content = sidebarBrainRow(name).querySelector('[data-item-section="content"]');
  if (content === null) throw new Error(`no name on "${name}"`);
  return content.getBoundingClientRect();
}

function shownTruncationMark(name: string): Element | undefined {
  const marks = [...sidebarBrainRow(name).querySelectorAll('[data-truncate-marker]')];
  if (marks.length === 0) throw new Error(`no truncation mark on "${name}"`);
  return marks.find((mark) => getComputedStyle(mark).opacity === '1');
}

async function showSharedBrains(names: readonly string[]) {
  const { shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: names.map((name, index) => ({
      brainId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      workspaceId: ACME.workspaceId,
      name,
      alias: `brain-${index}`,
      audience: 'team' as const,
    })),
  });
  await shownAt('/acme');
}

test('every shared brain in the sidebar shows its Shared icon at the same size, however long its name', async () => {
  await showSharedBrains([SHORT_NAME, ...LONGER_NAMES]);

  const reference = await waitFor(() => {
    const box = sharedIconBox(SHORT_NAME);
    expect(box.width).toBeGreaterThan(0);
    return box;
  });

  for (const name of LONGER_NAMES) {
    const icon = sharedIconBox(name);
    expect({ name, width: icon.width, height: icon.height }).toEqual({
      name,
      width: reference.width,
      height: reference.height,
    });
    expect(icon.right).toBe(reference.right);
    expect(nameBox(name).right).toBeLessThanOrEqual(icon.left);
  }
});

test('a brain name too long for the sidebar shows a truncation mark over the sidebar background, and one that fits shows none', async () => {
  const longest = LONGER_NAMES.at(-1) ?? '';
  await showSharedBrains([SHORT_NAME, longest]);

  const mark = await waitFor(() => {
    const shown = shownTruncationMark(longest);
    if (shown === undefined) throw new Error(`no truncation mark shown on "${longest}"`);
    return shown;
  });
  const panel = document.querySelector('[data-slot="shell-sidebar"] > [data-slot="sidebar-inner"]');
  if (panel === null) throw new Error('no sidebar panel');
  expect(getComputedStyle(mark).backgroundColor).toBe(getComputedStyle(panel).backgroundColor);
  expect(shownTruncationMark(SHORT_NAME)).toBeUndefined();
});

test('the resting Shared icon and the hovered menu button share the row’s trailing inset', async () => {
  await showSharedBrains([SHORT_NAME]);
  const row = await waitFor(() => sidebarBrainRow(SHORT_NAME));
  const restingIcon = sharedIconBox(SHORT_NAME);
  expect(restingIcon.width).toBeGreaterThan(0);
  expect(row).toHaveAccessibleDescription('Shared');

  await userEvent.hover(sidebarBrainRowLocator(SHORT_NAME));

  const button = await waitFor(sidebarBrainMenuButton);
  const buttonRight = button.getBoundingClientRect().right;
  const rowPadding = Number.parseFloat(getComputedStyle(row).paddingRight);
  expect(rowPadding).toBeGreaterThan(0);
  expect(row.getBoundingClientRect().right - buttonRight).toBeCloseTo(rowPadding, 1);
  expect(buttonRight).toBeCloseTo(restingIcon.right, 1);
});

test('only the shared brain with the visible menu button gives up its people icon', async () => {
  await showSharedBrains(['Atlas', 'Wiki']);
  const atlas = await waitFor(() => sidebarBrainRow('Atlas'));
  const wiki = sidebarBrainRow('Wiki');
  const atlasIcon = within(atlas).getByTitle('Shared');
  const wikiIcon = within(wiki).getByTitle('Shared');
  expect(atlasIcon).toBeVisible();
  expect(wikiIcon).toBeVisible();

  atlas.focus();
  await userEvent.keyboard('{End}');
  await waitFor(() => expect(wiki.matches(':focus')).toBe(true));
  await waitFor(() => expect(wikiIcon).not.toBeVisible());
  expectMenuButtonOver(wiki);
  expect(wiki).toHaveAccessibleDescription('Shared');
  expect(atlasIcon).toBeVisible();

  await userEvent.hover(sidebarBrainRowLocator('Atlas'));
  await waitFor(() => expect(atlasIcon).not.toBeVisible());
  expectMenuButtonOver(atlas);
  expect(wiki.matches(':focus')).toBe(true);
  expect(wikiIcon).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await waitFor(() => expect(wikiIcon).not.toBeVisible());
  expectMenuButtonOver(wiki);
  expect(atlasIcon).toBeVisible();

  await userEvent.keyboard('{Shift>}{F10}{/Shift}');
  await screen.findByRole('menu');
  expect(wikiIcon).not.toBeVisible();
  expect(wiki).toHaveAccessibleDescription('Shared');
  await closeMenuWithEscapeBackTo(wiki);

  await userEvent.hover(sidebarBrainRowLocator('Wiki'));
  await userEvent.click(sidebarBrainRowLocator('Wiki'), { button: 'right' });
  await closeMenuWithEscapeBackTo(wiki);
  await userEvent.hover(screen.getByRole('heading', { level: 1 }));
  await userEvent.keyboard('{Tab}');
  await waitFor(() => expect(wikiIcon).toBeVisible());
});

test('a hovered shared brain shows its people icon while scrolling hides its menu button', async () => {
  await showSharedBrains([SHORT_NAME]);
  const row = await waitFor(() => sidebarBrainRow(SHORT_NAME));
  const icon = within(row).getByTitle('Shared');
  await userEvent.hover(sidebarBrainRowLocator(SHORT_NAME));
  await waitFor(() => expect(icon).not.toBeVisible());
  const button = sidebarBrainMenuButton();
  expect(button).toBeVisible();
  const scroller = row.closest('[data-file-tree-virtualized-scroll="true"]');
  if (scroller === null) throw new Error('no tree scroll container');

  scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));

  expect(button).not.toBeVisible();
  expect(icon).toBeVisible();

  await waitFor(() => expect(icon).not.toBeVisible());
  expect(sidebarBrainMenuButton()).toBeVisible();
  expectMenuButtonOver(row);
});

test('a brain row menu and every item read right to left in Arabic', async () => {
  await showSharedBrains([SHORT_NAME]);
  const row = await waitFor(() => sidebarBrainRow(SHORT_NAME));
  act(() => readIn('ar'));
  expect(getComputedStyle(row).direction).toBe('rtl');
  const iconLeft = sharedIconBox(SHORT_NAME).left;
  await userEvent.hover(sidebarBrainRowLocator(SHORT_NAME));
  const button = await waitFor(sidebarBrainMenuButton);
  expect(button.getBoundingClientRect().left).toBeCloseTo(iconLeft, 1);
  await userEvent.click(button);
  const menu = await screen.findByRole('menu');
  await Promise.all(menu.getAnimations({ subtree: true }).map((animation) => animation.finished));

  expect(getComputedStyle(menu).direction).toBe('rtl');
  for (const item of within(menu).getAllByRole('menuitem'))
    expect(getComputedStyle(item).direction).toBe('rtl');
});

const NUMBERED_BRAINS = Array.from(
  { length: 30 },
  (_, index) => `Brain ${String(index + 1).padStart(2, '0')}`,
);

async function showNumberedBrains() {
  const { shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: NUMBERED_BRAINS.map((name, index) => ({
      brainId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      workspaceId: ACME.workspaceId,
      name,
      alias: `brain-${index}`,
    })),
  });
  await shownAt('/acme');
  await expect.element(sidebarBrainRowLocator('Brain 30')).toBeVisible();
  expect(sidebarBrainNames()).toEqual(NUMBERED_BRAINS);
}

function blankSpaceBelow(name: string): number {
  const list = document.querySelector('[data-slot="shell-project-tree"]');
  if (list === null) throw new Error('no brains list');
  return list.getBoundingClientRect().bottom - sidebarBrainRow(name).getBoundingClientRect().bottom;
}

test('the brains list ends at its last brain, with no blank space below it', async () => {
  await showNumberedBrains();

  expect(blankSpaceBelow('Brain 30')).toBeCloseTo(0, 0);
});

async function openFindABrain() {
  const sidebar = document.querySelector<HTMLElement>('[data-slot="shell-sidebar"]');
  if (sidebar === null) throw new Error('no sidebar');
  await userEvent.hover(within(sidebar).getByText('Brains', { exact: true }));
  await userEvent.click(within(sidebar).getByRole('button', { name: 'Find a brain' }));
  const findField = page.getByRole('textbox', { name: 'Find a brain', exact: true });
  await expect.element(findField).toBeVisible();
  await expect.poll(deepActiveElement).toBe(findField.element());
}

test('with Find open, the brains list ends at the last brain it shows', async () => {
  await showNumberedBrains();
  await openFindABrain();
  await expect.poll(() => blankSpaceBelow('Brain 30')).toBeCloseTo(0, 0);

  await userEvent.keyboard('brain 0');

  await expect.poll(sidebarBrainNames).toEqual(NUMBERED_BRAINS.slice(0, 9));
  await expect.poll(() => blankSpaceBelow('Brain 09')).toBeCloseTo(0, 0);
});

test('with Find open at a larger browser text size, the brains list still ends at the last brain it shows', async () => {
  const root = document.documentElement;
  const fontSize = root.style.fontSize;
  root.style.fontSize = '20px';
  onTestFinished(() => {
    root.style.fontSize = fontSize;
  });
  await showNumberedBrains();
  await openFindABrain();

  await userEvent.keyboard('brain 0');

  await expect.poll(sidebarBrainNames).toEqual(NUMBERED_BRAINS.slice(0, 9));
  await expect.poll(() => blankSpaceBelow('Brain 09')).toBeCloseTo(0, 0);
});

test.for(['0.5', '1.5'])(
  'with Find open at %s browser zoom, the brains list still ends at the last brain it shows',
  async (zoom) => {
    const root = document.documentElement;
    const previousZoom = root.style.zoom;
    root.style.zoom = zoom;
    onTestFinished(() => {
      root.style.zoom = previousZoom;
    });
    await showNumberedBrains();
    await openFindABrain();

    await userEvent.keyboard('brain 0');

    await expect.poll(sidebarBrainNames).toEqual(NUMBERED_BRAINS.slice(0, 9));
    await expect.poll(() => blankSpaceBelow('Brain 09')).toBeCloseTo(0, 0);
  },
);

test('a Find with no matches shows no brains under No brains match, to sight or to a screen reader', async () => {
  await showNumberedBrains();
  await openFindABrain();
  await expect.element(sidebarBrainRowLocator('Brain 01')).toBeInViewport();

  await userEvent.keyboard('zzz');

  await expect.element(page.getByText('No brains match')).toBeVisible();
  expect(sidebarBrainNames()).not.toEqual([]);
  await expect.element(page.elementLocator(sidebarBrainRow('Brain 01'))).not.toBeInViewport();
  await expect.element(sidebarBrainRowLocator('Brain 01')).not.toBeInTheDocument();
});

test('after a Find with no matches, Find stays focused and editing the query brings the brains back', async () => {
  await showNumberedBrains();
  await openFindABrain();
  const findField = page.getByRole('textbox', { name: 'Find a brain', exact: true });
  await userEvent.keyboard('brain 0z');
  await expect.element(page.getByText('No brains match')).toBeVisible();

  await userEvent.keyboard('{Backspace}');

  await expect.poll(sidebarBrainNames).toEqual(NUMBERED_BRAINS.slice(0, 9));
  await expect.element(sidebarBrainRowLocator('Brain 01')).toBeInViewport();
  expect(deepActiveElement()).toBe(findField.element());
});

function rowDecorationText(name: string): string | null {
  const decoration = sidebarBrainRow(name).querySelector('[data-item-section="decoration"]');
  const text = decoration?.textContent?.trim() ?? '';
  return text === '' ? null : text;
}

test('a brain row that turned ready stops saying Setting up', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [
      {
        brainId: 'b0000019-0000-4000-8000-000000000000',
        workspaceId: ACME.workspaceId,
        name: 'Handbook',
        alias: 'handbook',
      },
      {
        brainId: 'b000001f-0000-4000-8000-000000000000',
        workspaceId: ACME.workspaceId,
        name: 'Roadmap',
        alias: 'roadmap',
        status: 'pending',
        audience: 'restricted',
      },
    ],
  });
  await shownAt('/acme');
  await waitFor(() => expect(rowDecorationText('Roadmap')).toBe('Setting up'));

  const roadmap = fake.brains.get('b000001f-0000-4000-8000-000000000000');
  if (roadmap === undefined) throw new Error('the pending brain was not seeded');
  fake.brains.set('b000001f-0000-4000-8000-000000000000', {
    ...roadmap,
    brain: { ...roadmap.brain, status: 'ready' },
  });
  const brainsQuery = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(ACME.workspaceId);
  await act(() => queryClient.invalidateQueries({ queryKey: brainsQuery.queryKey }));
  await waitFor(() =>
    expect(
      queryClient
        .getQueryData(brainsQuery.queryKey)
        ?.items.find((item) => item.id === 'b000001f-0000-4000-8000-000000000000')?.status,
    ).toBe('ready'),
  );

  await waitFor(() => expect(rowDecorationText('Roadmap')).toBeNull());
  expect(sidebarBrainRow('Roadmap').getAttribute('aria-description')).toBeNull();
});
