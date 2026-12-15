import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppHeader } from '@/components/AppHeader';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibility,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const shell = vi.hoisted(() => ({ singleFile: false }));

vi.mock('@/lib/single-file-mode', () => ({
  useSingleFileMode: () => shell.singleFile,
}));
vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  return { ...actual, useServerServesSearch: () => true };
});
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
  }),
}));
vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));
vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

const PANE_HIDDEN: PaneVisibility = { open: false, onScreen: false };

function setElectronHost(options: { platform?: string; menu?: boolean } = {}) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: options.platform,
      menu: options.menu ? { dispatch: async () => null } : undefined,
      config: {
        mode: 'editor',
        projectName: 'Field Notes',
        projectPath: '/projects/field-notes',
        capabilities: { localFs: true },
      },
      state: { query: () => Promise.resolve({}) },
      project: { listRecent: () => Promise.resolve([]) },
    },
  });
}

function publishPanes(editor: PaneVisibility | null = null) {
  act(() => {
    paneVisibilityStore.publish({ editor, agents: PANE_HIDDEN, terminal: PANE_HIDDEN });
  });
}

function renderHeader(onOpenSearch: () => void = () => {}) {
  const frame = document.createElement('div');
  frame.style.width = '1280px';
  document.body.append(frame);
  const view = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AppHeader onOpenSearch={onOpenSearch} onSearchIntent={() => {}} />
      </TooltipProvider>
    </QueryClientProvider>,
    { container: frame },
  );
  return { frame, view };
}

function group(name: 'leading' | 'center' | 'trailing'): HTMLElement {
  const element = screen
    .getByRole('banner')
    .querySelector<HTMLElement>(`[data-app-header-${name}]`);
  if (element === null) throw new Error(`The header has no ${name} group`);
  return element;
}

function follows(earlier: Element, later: Element): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function trailingInOrder(): HTMLElement[] {
  return [
    screen.getByTestId('presence-bar'),
    screen.getByRole('button', { name: 'Settings' }),
    screen.getByRole('button', { name: 'Resources' }),
    screen.getByTestId('header-pane-divider'),
    screen.getByRole('button', { name: 'Terminal' }),
    screen.getByRole('button', { name: 'Agents' }),
  ];
}

function overflowTrigger(): HTMLElement | null {
  return screen.queryByTestId('header-overflow-actions-trigger');
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  shell.singleFile = false;
  Reflect.deleteProperty(window, 'okDesktop');
  __resetPaneVisibilityStoreForTests();
});

test('a single-file window keeps global actions and the pane buttons, with no search or history', async () => {
  shell.singleFile = true;
  setElectronHost({ platform: 'win32', menu: true });
  publishPanes({ open: true, onScreen: true });
  renderHeader();

  expect(screen.getByRole('banner', { name: 'Application' })).toBeVisible();
  expect(screen.getByTestId('presence-bar')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Resources' })).toBeVisible();
  expect(await screen.findByTestId('app-menubar')).toBeVisible();
  const panes = screen.getByRole('group', { name: 'Panels' });
  expect(
    within(panes)
      .getAllByRole('button')
      .map((button) => button.ariaLabel),
  ).toEqual(['Editor', 'Terminal', 'Agents']);
  expect(screen.queryByRole('button', { name: SEARCH_NAME })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  expect(screen.queryByTestId('navigation-history-controls')).toBeNull();
});

test('on Electron the pane buttons are buttons the header lets through, and the divider beside them is not', () => {
  setElectronHost();
  publishPanes();
  renderHeader();

  const header = screen.getByRole('banner');
  expect(header.dataset.electronDrag).toBe('');
  for (const name of ['Terminal', 'Agents']) {
    const button = screen.getByRole('button', { name });
    expect(header.contains(button)).toBe(true);
    expect(button.tagName, `${name} must be a <button> for the header's no-drag rule`).toBe(
      'BUTTON',
    );
  }
  const divider = screen.getByTestId('header-pane-divider');
  expect(header.contains(divider)).toBe(true);
  expect(divider.closest('button, a')).toBeNull();
});

describe('a web host', () => {
  test('puts search in the centre and shows no navigation history', () => {
    renderHeader();

    const search = screen.getByRole('button', { name: SEARCH_NAME });
    expect(group('center').contains(search)).toBe(true);
    expect(group('leading').contains(search)).toBe(false);
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Forward' })).toBeNull();
  });

  test('search shows its shortcut and opens the command palette', async () => {
    const onOpenSearch = vi.fn();
    renderHeader(onOpenSearch);

    const search = screen.getByRole('button', { name: SEARCH_NAME });
    expect(search.querySelector('kbd')).toBeVisible();
    await userEvent.click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  test('the centre holds the search bar alone', () => {
    renderHeader();

    const centre = group('center');
    expect(
      within(centre)
        .getAllByRole('button')
        .map((button) => button.ariaLabel),
    ).toEqual(['Search']);
  });

  test('the trailing group holds presence, settings and resources, then a divider, Terminal and Agents, in that order', () => {
    publishPanes();
    renderHeader();

    const controls = trailingInOrder();
    for (const control of controls) expect(group('trailing').contains(control)).toBe(true);
    for (let index = 1; index < controls.length; index += 1) {
      expect(follows(controls[index - 1], controls[index])).toBe(true);
    }
  });
});

test('when folded, the divider and the pane buttons stay in the header after "More actions" and out of its panel, and keep their place when room returns', async () => {
  publishPanes();
  const { frame } = renderHeader();

  act(() => {
    frame.style.width = '220px';
  });
  await expect.poll(overflowTrigger).not.toBeNull();
  const trigger = overflowTrigger() as HTMLElement;
  const paneControls = [
    screen.getByTestId('header-pane-divider'),
    screen.getByRole('button', { name: 'Terminal' }),
    screen.getByRole('button', { name: 'Agents' }),
  ];
  for (const control of paneControls) {
    expect(group('trailing').contains(control)).toBe(true);
    expect(follows(trigger, control)).toBe(true);
  }
  await userEvent.click(trigger);
  const panel = await screen.findByRole('dialog', { name: 'More actions' });
  expect(within(panel).getByRole('button', { name: 'Resources' })).toBeTruthy();
  expect(within(panel).getByTestId('presence-bar')).toBeTruthy();
  for (const control of paneControls) expect(panel.contains(control)).toBe(false);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => screen.queryByRole('dialog', { name: 'More actions' })).toBeNull();

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(overflowTrigger).toBeNull();
  const controls = trailingInOrder();
  for (const control of controls) expect(group('trailing').contains(control)).toBe(true);
  for (let index = 1; index < controls.length; index += 1) {
    expect(follows(controls[index - 1], controls[index])).toBe(true);
  }
});

test('when the actions fold, Agents drops its text and search drops its shortcut, and both return with the room', async () => {
  publishPanes();
  const { frame } = renderHeader();
  const agents = () => screen.getByRole('button', { name: 'Agents' });
  const shortcut = () => screen.getByRole('button', { name: SEARCH_NAME }).querySelector('kbd');
  expect(agents().textContent).toBe('Agents');
  expect(shortcut()).not.toBeNull();

  act(() => {
    frame.style.width = '220px';
  });
  await expect.poll(overflowTrigger).not.toBeNull();
  expect(agents().textContent).toBe('');
  expect(shortcut()).toBeNull();

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(overflowTrigger).toBeNull();
  expect(agents().textContent).toBe('Agents');
  expect(shortcut()).not.toBeNull();
});

test('on a very narrow header search shrinks to its icon only after the actions fold, and the bar comes back with the room', async () => {
  publishPanes();
  const { frame } = renderHeader();
  const searchHasLabel = () =>
    within(screen.getByRole('button', { name: SEARCH_NAME })).queryByText(SEARCH_NAME) !== null;
  expect(searchHasLabel()).toBe(true);

  act(() => {
    frame.style.width = '150px';
  });
  await expect.poll(searchHasLabel).toBe(false);
  expect(overflowTrigger()).not.toBeNull();
  const search = screen.getByRole('button', { name: SEARCH_NAME });
  expect(group('center').contains(search)).toBe(true);
  expect(search.textContent).toBe('');

  act(() => {
    frame.style.width = '1280px';
  });
  await expect.poll(searchHasLabel).toBe(true);
  await expect.poll(overflowTrigger).toBeNull();
});
