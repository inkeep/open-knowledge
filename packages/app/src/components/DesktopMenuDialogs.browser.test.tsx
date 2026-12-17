import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge, OkMenuAction } from '@/lib/desktop-bridge-types';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DesktopMenuDialogs } from './DesktopMenuDialogs';

const failure = vi.hoisted(() => ({
  enabled: false,
  error: new Error('report dialog failed to render'),
}));

vi.mock(import('./ReportBugDialog'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ReportBugDialog: (props) => {
      if (failure.enabled && props.capture !== null) throw failure.error;
      return <actual.ReportBugDialog {...props} />;
    },
  };
});

const FEEDBACK_TITLE = 'How do you like OpenKnowledge?';
const SYSTEM_WIDE_LOG_COPY = 'No brain is open, so brain server logs are not included.';

function renderDesktopDialogs() {
  let listener: Parameters<OkDesktopBridge['onMenuAction']>[0] | undefined;
  const bridge = {
    platform: 'linux',
    windowKind: 'main',
    onMenuAction: (onMenuAction) => {
      listener = onMenuAction;
      return () => {
        listener = undefined;
      };
    },
  } satisfies Pick<OkDesktopBridge, 'onMenuAction' | 'platform' | 'windowKind'>;
  vi.stubGlobal('okDesktop', bridge);
  renderWithI18n(
    <TooltipProvider>
      <DesktopMenuDialogs />
    </TooltipProvider>,
  );
  return async (action: OkMenuAction) => {
    if (listener === undefined) throw new Error('Desktop menu listener was not installed');
    const dispatch = listener;
    await act(async () => dispatch(action, { launcherBorne: false }));
  };
}

function showLocalBrain(): void {
  const brainId = parseDeviceBrainId('0a0b0c0d-0000-4000-8000-000000000001');
  if (brainId === undefined) throw new Error('Invalid device brain fixture');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:5200',
    name: 'Notes',
    folder: '/fixtures/notes',
  });
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  __resetLocalMenuActionBusForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  failure.enabled = false;
});

test('report-bug opens a system-wide report with no project mounted', async () => {
  const dispatch = renderDesktopDialogs();
  await dispatch('report-bug');

  const dialog = page.getByRole('dialog', { name: 'Report a bug' });
  await dialog.getByRole('button', { name: "What's sent" }).click();
  const included = await screen.findByRole('dialog', { name: 'Sent with every report' });
  expect(within(included).getByText(SYSTEM_WIDE_LOG_COPY, { exact: false })).toBeTruthy();
});

test('send-feedback opens its dialog with no project mounted', async () => {
  const dispatch = renderDesktopDialogs();
  await dispatch('send-feedback');

  await expect.element(page.getByRole('dialog', { name: FEEDBACK_TITLE })).toBeVisible();
});

test('a project window reports scoped to its project', async () => {
  showLocalBrain();
  const dispatch = renderDesktopDialogs();
  await dispatch('report-bug');

  const dialog = page.getByRole('dialog', { name: 'Report a bug' });
  await dialog.getByRole('button', { name: "What's sent" }).click();
  const included = within(await screen.findByRole('dialog', { name: 'Sent with every report' }));
  expect(included.getByText(/OpenKnowledge logs from this computer/)).toBeTruthy();
  expect(included.queryByText(SYSTEM_WIDE_LOG_COPY, { exact: false })).toBeNull();
});

test('a menu dialog that fails to render leaves the other menu dialogs working', async () => {
  failure.enabled = true;
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispatch = renderDesktopDialogs();

  await dispatch('report-bug');

  expect(logged.mock.calls.flat()).toContain(failure.error);
  await dispatch('send-feedback');

  await expect.element(page.getByRole('dialog', { name: FEEDBACK_TITLE })).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'Report a bug' })).toBeNull();
});
