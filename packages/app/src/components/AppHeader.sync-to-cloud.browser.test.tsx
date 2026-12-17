import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppHeader } from '@/components/AppHeader';
import {
  forgetAddToCloudResume,
  noteAddToCloudResume,
  takeAddToCloudResume,
} from '@/components/cloud/add-to-cloud-resume';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

const host = vi.hoisted(() => ({ storeBacked: false, cloudWindow: false }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
  }),
}));

vi.mock('@/lib/single-file-mode', () => ({
  useSingleFileMode: () => window.okDesktop?.windowKind === 'lone-file',
}));

vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  return {
    ...actual,
    brainCapabilities: () => ({
      ...actual.brainCapabilities(),
      cloudFolderMirror: host.cloudWindow,
    }),
  };
});

vi.mock('@/components/AppMenubar', () => ({ AppMenubar: () => null }));

vi.mock('@/components/ProjectSwitcher', () => ({
  ProjectSwitcher: () => <div data-testid="project-switcher" />,
}));

vi.mock('@/components/NavigationHistoryControls', () => ({
  NavigationHistoryControls: () => null,
}));

vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));

vi.mock('@/components/CloudFolderBadge', () => ({
  CloudFolderBadge: () => <div data-testid="cloud-folder-badge" />,
}));

vi.mock('@/components/InstanceBadge', () => ({ InstanceBadge: () => null }));
vi.mock('@/components/SettingsButton', () => ({
  SettingsButton: () => <div data-testid="settings-button" />,
}));
vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <div data-testid="help-popover" />,
}));

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const CLOUD_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
const FOLDER = '/Users/me/Field Notes';
const ROOMY = { header: 1_280, leading: 57, trailing: 260, collapsedTrailing: 44 };
const CRAMPED = { header: 107, leading: 57, trailing: 260, collapsedTrailing: 44 };

let metrics = ROOMY;

const layoutOffsetWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'offsetWidth',
)?.get;

function mockHeaderMetrics(current: () => typeof ROOMY) {
  return vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    const { header, leading, trailing, collapsedTrailing } = current();
    if (this.hasAttribute('data-app-header')) return header;
    if (this.hasAttribute('data-app-header-leading')) return leading;
    if (this.hasAttribute('data-app-header-trailing')) {
      return this.querySelector('[data-testid="header-overflow-actions-trigger"]') === null
        ? trailing
        : collapsedTrailing;
    }
    return layoutOffsetWidth?.call(this) ?? 0;
  });
}

function HeaderProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

function renderHeader() {
  return render(<AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />, {
    wrapper: HeaderProviders,
  });
}

function moveToCloudInHeader() {
  return within(screen.getByRole('banner', { name: 'Application' })).queryByRole('button', {
    name: 'Move to cloud',
    exact: true,
  });
}

function desktopBridge(
  mcpLauncher: 'cloud' | 'standard',
  status: CloudConvertStatus | null,
  windowKind: 'main' | 'lone-file' = 'main',
) {
  const cloud = {
    convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
    convertPreview: vi.fn(async () => ({ ok: false, reason: 'sign-in-required' })),
    convertStart: vi.fn(),
    convertStatus: vi.fn(async () => status),
    convertStop: vi.fn(),
    convertDismiss: vi.fn(),
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      windowKind,
      config: { mcpLauncher, capabilities: { localFs: !host.storeBacked && !host.cloudWindow } },
      cloud,
    },
  });
  return cloud;
}

function showCloudBrain() {
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId(CLOUD_BRAIN_ID);
  if (server === undefined || brainId === undefined) throw new Error('the brain id parses');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Field Notes',
  });
}

function showLocalDesktopBrain(
  options: {
    status?: CloudConvertStatus | null;
    storeBacked?: boolean;
    mcpLauncher?: 'cloud' | 'standard';
  } = {},
) {
  host.storeBacked = options.storeBacked === true;
  const brainId = parseDeviceBrainId(BRAIN_ID);
  if (brainId === undefined) throw new Error('the brain id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:52011',
    name: 'Field Notes',
    folder: host.storeBacked ? null : FOLDER,
  });
  return desktopBridge(options.mcpLauncher ?? 'cloud', options.status ?? null);
}

beforeEach(() => {
  metrics = ROOMY;
  mockHeaderMetrics(() => metrics);
});

afterEach(() => {
  forgetAddToCloudResume();
  queryClient.clear();
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
  switchBrainScope({ brainPath: null });
  host.storeBacked = false;
  host.cloudWindow = false;
});

test('device mode neither offers conversion nor asks Cloud about progress', () => {
  const cloud = showLocalDesktopBrain();
  if (!window.okDesktop) throw new Error('Missing bridge');
  Object.assign(window.okDesktop.config, { cloudServer: null });
  renderHeader();
  expect(moveToCloudInHeader()).toBeNull();
  expect(cloud.convertStatus).not.toHaveBeenCalled();
});

describe('The regular edition', () => {
  test('a local brain offers Move to cloud in OpenKnowledge and OpenKnowledge Beta', () => {
    showLocalDesktopBrain({ mcpLauncher: 'standard' });
    renderHeader();

    expect(moveToCloudInHeader()).not.toBeNull();
  });
});

describe('In the cloud', () => {
  test('a cloud brain shows its folder status without a Move to cloud action', async () => {
    host.cloudWindow = true;
    desktopBridge('cloud', null);
    showCloudBrain();
    renderHeader();

    expect(await screen.findByTestId('cloud-folder-badge')).toBeTruthy();
    expect(moveToCloudInHeader()).toBeNull();
  });

  test('a web window has no Move to cloud action', () => {
    showCloudBrain();
    renderHeader();

    expect(moveToCloudInHeader()).toBeNull();
  });
});

describe('On this computer', () => {
  test('a single-file window has no Move to cloud action', async () => {
    const path = '/Users/me/notes.md';
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52012',
        documentName: 'notes',
        fileName: 'notes.md',
        path,
      },
      await loneFileDigest(path),
    );
    desktopBridge('cloud', null, 'lone-file');
    renderHeader();

    expect(moveToCloudInHeader()).toBeNull();
  });

  test('a desktop window without an open brain has no Move to cloud action', () => {
    desktopBridge('cloud', null);
    renderHeader();

    expect(moveToCloudInHeader()).toBeNull();
  });

  test('a local brain in the Cloud edition says where it lives and starts the move to cloud from there', async () => {
    const cloud = showLocalDesktopBrain();
    renderHeader();

    const chip = await screen.findByTestId('local-project-chip');
    expect(chip.textContent).toBe('Move to cloud');
    await userEvent.click(chip);

    await screen.findByRole('dialog', { name: 'On this computer' });
    expect((await screen.findByTestId('local-project-note')).textContent).toBe(
      'This brain is only on this computer. Move it to a cloud workspace, and its folder keeps syncing.',
    );
    expect(document.body.textContent).not.toContain(FOLDER);
    const start = screen.getByTestId('local-project-start-sync');
    expect(start.textContent).toBe('Move to cloud');
    await userEvent.click(start);

    await screen.findByTestId('add-to-cloud-dialog');
    await waitFor(() => expect(cloud.convertStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('local-project-start-sync')).toBeNull());
  });

  test('Move to cloud while signed out goes straight to the browser and remembers to come back', async () => {
    const cloud = showLocalDesktopBrain();
    cloud.convertPreview.mockImplementation(async ({ interactive }: { interactive: boolean }) =>
      interactive ? new Promise(() => {}) : { ok: false, reason: 'sign-in-required' },
    );
    renderHeader();

    await userEvent.click(await screen.findByTestId('local-project-chip'));
    await userEvent.click(await screen.findByTestId('local-project-start-sync'));

    await waitFor(() =>
      expect(cloud.convertPreview.mock.calls).toEqual([
        [{ interactive: false }],
        [{ interactive: true }],
      ]),
    );
    expect(takeAddToCloudResume()).toBe(true);
  });

  test('after signing in reloads the window, Move to cloud opens again without a second sign-in', async () => {
    const cloud = showLocalDesktopBrain();
    noteAddToCloudResume();
    renderHeader();

    await screen.findByTestId('add-to-cloud-dialog');
    await screen.findByTestId('add-to-cloud-sign-in');
    expect(cloud.convertPreview.mock.calls).toEqual([[{ interactive: false }]]);
    expect(takeAddToCloudResume()).toBe(false);
  });

  test('a move in progress shows as Moving to cloud and opens its progress', async () => {
    showLocalDesktopBrain({
      status: {
        attemptId: 'attempt-1',
        stage: 'uploading',
        progress: { done: 1, total: 4 },
        problem: null,
        planLimit: null,
        message: null,
        projectUrl: null,
        canStop: true,
        waiting: [],
      },
    });
    renderHeader();

    await waitFor(() => {
      expect(screen.getByTestId('local-project-chip').getAttribute('data-state')).toBe('syncing');
    });
    const chip = screen.getByTestId('local-project-chip');
    expect(chip.textContent).toBe('Moving to cloud');
    await userEvent.click(chip);

    await screen.findByTestId('add-to-cloud-dialog');
    expect(screen.queryByTestId('local-project-start-sync')).toBeNull();
  });

  test.each([
    ['needs-attention', 'Move to cloud needs attention', 'warning'],
    ['failed', 'Move to cloud failed', 'ghost'],
    ['stopped', 'Move to cloud stopped', 'ghost'],
  ] as const)(
    'a %s move shows on the chip and opens what happened',
    async (stage, label, variant) => {
      showLocalDesktopBrain({
        status: {
          attemptId: 'attempt-1',
          stage,
          progress: null,
          problem: stage === 'stopped' ? null : 'network',
          planLimit: null,
          message: null,
          projectUrl: null,
          canStop: false,
          waiting: [],
        },
      });
      renderHeader();

      await waitFor(() => {
        expect(screen.getByTestId('local-project-chip').getAttribute('data-state')).toBe(stage);
      });
      const chip = screen.getByTestId('local-project-chip');
      expect(chip.textContent).toBe(label);
      expect(chip.getAttribute('data-variant')).toBe(variant);
      expect(chip.classList.contains('text-destructive')).toBe(stage === 'failed');
      await userEvent.click(chip);

      await screen.findByTestId('add-to-cloud-dialog');
      expect(screen.queryByTestId('local-project-start-sync')).toBeNull();
    },
  );

  test('a local brain kept in SQLite, with no folder of files, still starts the move to cloud', async () => {
    showLocalDesktopBrain({ storeBacked: true });
    renderHeader();

    const chip = await screen.findByTestId('local-project-chip');
    expect(chip.textContent).toBe('Move to cloud');
    await userEvent.click(chip);

    expect(
      await screen.findByText('This brain is only on this computer. Move it to a cloud workspace.'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('folder sync');
    await userEvent.click(await screen.findByTestId('local-project-start-sync'));

    await screen.findByTestId('add-to-cloud-dialog');
  });

  test('starting the move to cloud still works when the top bar folds into More actions', async () => {
    metrics = CRAMPED;
    showLocalDesktopBrain();
    renderHeader();

    await userEvent.click(await screen.findByTestId('header-overflow-actions-trigger'));
    const panel = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-header-overflow-actions]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    await userEvent.click(within(panel).getByTestId('local-project-chip'));
    await userEvent.click(await screen.findByTestId('local-project-start-sync'));

    await screen.findByTestId('add-to-cloud-dialog');
  });
});
