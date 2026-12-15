import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  sidebarBrainMenuButton,
  sidebarBrainNames,
  sidebarBrainRow,
} from './shell-brain-tree.test-helper';
import { closeShell, LAUNCH, openShellAt, ROADMAP } from './shell-notification-toasts.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(async () => {
  await closeShell();
  act(() => switchBrainScope(getBrainScope()));
});

function workspaceSidebar(): HTMLElement {
  const sidebar = document.querySelector<HTMLElement>('[data-slot="shell-sidebar"]');
  if (sidebar === null) throw new Error('The shell rendered no workspace sidebar.');
  return sidebar;
}

function findToggle(): HTMLElement {
  return within(workspaceSidebar()).getByRole('button', { name: 'Find a brain' });
}

async function openFilteredBrainMenu(): Promise<HTMLElement> {
  await openShellAt('/acme', [], [], 'mounted');
  await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(sidebarBrainNames()).toEqual([LAUNCH.name, ROADMAP.name]));
  await userEvent.hover(within(workspaceSidebar()).getByText('Brains', { exact: true }));
  await userEvent.click(findToggle());
  await userEvent.keyboard(ROADMAP.alias);
  await waitFor(() => expect(sidebarBrainNames()).toEqual([ROADMAP.name]));
  await userEvent.hover(sidebarBrainRow(ROADMAP.name));
  await userEvent.click(await waitFor(sidebarBrainMenuButton));
  const menu = await screen.findByRole('menu');
  expect(findToggle()).toHaveAttribute('aria-pressed', 'true');
  return menu;
}

interface DriverPoint {
  readonly x: number;
  readonly y: number;
}

function inTopFrame(element: Element): DriverPoint {
  const box = element.getBoundingClientRect();
  let x = box.left + box.width / 2;
  let y = box.top + box.height / 2;
  let frame: Window = window;
  while (frame.frameElement instanceof HTMLElement) {
    const host = frame.frameElement;
    const hostBox = host.getBoundingClientRect();
    const scale = host.offsetWidth === 0 ? 1 : hostBox.width / host.offsetWidth;
    x = hostBox.left + (host.clientLeft + x) * scale;
    y = hostBox.top + (host.clientTop + y) * scale;
    frame = frame.parent;
  }
  return { x, y };
}

async function penTap(element: Element): Promise<void> {
  const point = inTopFrame(element);
  const tip = { ...point, pointerType: 'pen', button: 'left', clickCount: 1 } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...tip, buttons: 1 });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...tip, buttons: 0 });
}

function recordClicks(target: HTMLElement): string[] {
  const origins: string[] = [];
  target.addEventListener(
    'click',
    (event) => {
      origins.push(event.isTrusted && event instanceof PointerEvent ? event.pointerType : 'other');
    },
    true,
  );
  return origins;
}

describe('Find a brain with a filtered brain row menu open', () => {
  test.each([
    { pointer: 'mouse', press: (target: HTMLElement) => userEvent.click(target) },
    { pointer: 'pen', press: penTap },
  ])(
    'one $pointer press on Find closes the menu and the search and restores all brains',
    async ({ pointer, press }) => {
      await openFilteredBrainMenu();
      const find = findToggle();
      const clicks = recordClicks(find);

      await press(find);

      expect(clicks).toEqual([pointer]);
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await waitFor(() => expect(findToggle()).toHaveAttribute('aria-pressed', 'false'));
      await waitFor(() => expect(sidebarBrainNames()).toEqual([LAUNCH.name, ROADMAP.name]));
    },
  );
});

describe('a touch press outside a filtered brain row menu', () => {
  test('closes the menu and the search when the finger lands, before it lifts', async () => {
    await openFilteredBrainMenu();
    const heading = screen.getByRole('heading', { level: 1 });
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    onTestFinished(async () => {
      await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
    });

    await cdp().send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [inTopFrame(heading)],
    });
    try {
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await waitFor(() => expect(findToggle()).toHaveAttribute('aria-pressed', 'false'));
    } finally {
      await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await waitFor(() => expect(sidebarBrainNames()).toEqual([LAUNCH.name, ROADMAP.name]));
  });
});
