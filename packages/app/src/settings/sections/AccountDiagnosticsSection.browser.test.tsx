import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { queryClient } from '@/lib/data/query-client';
import type { LocalDiagnosticEntry } from '@/lib/local-diagnostics/diagnostic-entry';
import { localDiagnosticRecording, recordLocalDiagnostic } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import { toast } from '@/lib/toast';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import {
  chooseRecording,
  installBrowserRecorder,
  peerSaves,
  refuseProfileReads,
  resetRecordingChoice,
} from '@/settings/root/browser-device-settings.test-helper';
import { BrowserDeviceSettingsHost } from '@/settings/root/DeviceSettingsHost';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AccountDiagnosticsSection } from './AccountDiagnosticsSection';

function renderSection(section: ReactElement) {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <BrowserDeviceSettingsHost>{section}</BrowserDeviceSettingsHost>
    </QueryClientProvider>,
  );
}

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await resetRecordingChoice();
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  toast.clearAll();
  queryClient.clear();
  uninstall();
  await resetRecordingChoice();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function recordSomething(): Promise<void> {
  recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/project' });
  expect((await localDiagnosticRecording.summary()).entries).toBeGreaterThan(0);
}

const recordSwitch = () => screen.findByRole('switch', { name: 'Record detailed diagnostics' });

describe('diagnostics recording in Cloud web settings', () => {
  test('the switch is on by default and turning it off stops recording and clears it', async () => {
    await recordSomething();
    renderSection(<AccountDiagnosticsSection />);
    expect(await recordSwitch()).toBeChecked();

    await userEvent.click(await recordSwitch());

    expect(await recordSwitch()).not.toBeChecked();
    expect(
      (await browserDeviceSettings.place.client.read()).settings['diagnostics.record']?.value,
    ).toBe(false);
    recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/' });
    await waitFor(async () =>
      expect(await localDiagnosticRecording.summary()).toEqual({
        entries: 0,
        bytes: 0,
        oldestAt: null,
      }),
    );
  });

  test('a person whose change is not saved and whose recording is not deleted is told both', async () => {
    await recordSomething();
    renderSection(
      <>
        <AccountDiagnosticsSection />
        <BaseToaster />
      </>,
    );
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    vi.spyOn(indexedDB, 'databases').mockRejectedValue(new DOMException('Refused', 'UnknownError'));

    await userEvent.click(await recordSwitch());

    expect(
      await screen.findByText(
        'Your change was not saved, and recorded detailed diagnostics could not be deleted. Try again in a moment.',
      ),
    ).toBeVisible();
  });

  test('the switch reads off again on the next visit', async () => {
    await chooseRecording(false);
    renderSection(<AccountDiagnosticsSection />);

    expect(await recordSwitch()).not.toBeChecked();
  });

  test('when the browser refuses to read the choice again, the row shows the answered Off as the last known choice, with no switch', async () => {
    await chooseRecording(false);
    renderSection(<AccountDiagnosticsSection />);
    expect(await recordSwitch()).not.toBeChecked();

    await refuseProfileReads();
    await peerSaves('true');

    const row = await screen.findByRole('group', { name: 'Record detailed diagnostics' });
    expect(row).toHaveAccessibleDescription(/^Off Showing the last known choice/);
    expect(screen.queryByRole('switch', { name: 'Record detailed diagnostics' })).toBeNull();
  });

  test('Clear deletes what was recorded and keeps recording', async () => {
    const beforeClear = {
      at: Date.now(),
      kind: 'page',
      route: '/files',
    } satisfies LocalDiagnosticEntry;
    recordLocalDiagnostic(beforeClear);
    expect(await localDiagnosticRecording.preview(Infinity)).toContainEqual(beforeClear);
    renderSection(<AccountDiagnosticsSection />);

    await userEvent.click(await screen.findByRole('button', { name: 'Clear recording so far' }));

    expect(await recordSwitch()).toBeChecked();
    const afterClear = {
      at: Date.now(),
      kind: 'page',
      route: '/workspace/settings',
    } satisfies LocalDiagnosticEntry;
    recordLocalDiagnostic(afterClear);
    const recorded = await localDiagnosticRecording.preview(Infinity);
    expect(recorded).not.toContainEqual(beforeClear);
    expect(recorded).toContainEqual(afterClear);
  });
});

test('an applied Off with a refused save deletes the recording and reports the save failure', async () => {
  await recordSomething();
  renderSection(
    <>
      <AccountDiagnosticsSection />
      <BaseToaster />
    </>,
  );
  const toggle = await recordSwitch();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  await userEvent.click(toggle);
  expect(
    await screen.findByText('Your change was not saved. Try again in a moment.'),
  ).toBeVisible();
  expect(toggle).not.toBeChecked();
  recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/other' });
  expect((await localDiagnosticRecording.summary()).entries).toBe(0);
  expect(localStorage.getItem('ok-device-setting-diagnostics.record')).toBeNull();
});

test('the row reports the deletion that failed when the saved Off stopped the recorder', async () => {
  await recordSomething();
  renderSection(
    <>
      <AccountDiagnosticsSection />
      <BaseToaster />
    </>,
  );
  const toggle = await recordSwitch();
  vi.spyOn(indexedDB, 'databases').mockRejectedValueOnce(
    new DOMException('Refused', 'UnknownError'),
  );
  await userEvent.click(toggle);
  expect(
    await screen.findByText(
      'Recorded detailed diagnostics could not be deleted. Try again in a moment.',
    ),
  ).toBeVisible();
  expect(toggle).not.toBeChecked();
  expect(localStorage.getItem('ok-device-setting-diagnostics.record')).toBe('false');
  expect((await localDiagnosticRecording.summary()).entries).toBeGreaterThan(0);
});

test("What's recorded opens a summary of what the recording keeps and never keeps", async () => {
  renderSection(<AccountDiagnosticsSection />);

  await userEvent.click(await screen.findByRole('button', { name: "What's recorded" }));

  const summary = await screen.findByRole('dialog', { name: "What's recorded" });
  expect(within(summary).getByText('Never recorded')).toBeVisible();
  expect(
    within(summary).getByText('What you type, copy, paste or search for, or ask Ask AI.'),
  ).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test("opening What's recorded from the keyboard puts focus on the summary, not on its closing link", async () => {
  renderSection(<AccountDiagnosticsSection />);
  const trigger = await screen.findByRole('button', { name: "What's recorded" });

  trigger.focus();
  await userEvent.keyboard('{Enter}');

  const summary = await screen.findByRole('dialog', { name: "What's recorded" });
  await waitFor(() => expect(summary).toHaveFocus());
  expect(within(summary).getByRole('link', { name: /Full details/ })).not.toHaveFocus();
});
