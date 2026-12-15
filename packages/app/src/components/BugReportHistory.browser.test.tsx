import type { OkBugReportListRow } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { bugReportSendManager } from '@/lib/bug-report-send-manager';
import { queryClient } from '@/lib/data/query-client';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BugReportHistoryList } from './BugReportHistory';

const CLOUD_SERVER = parseCloudServer('https://app.openknowledge.com');
if (CLOUD_SERVER === undefined) throw new Error('the fixture server was refused');

const FAILED_ROW: OkBugReportListRow = {
  id: 'retry-bugreport.zip',
  createdAt: '2026-11-17T12:00:00.000Z',
  bundleLevel: 'standard',
  state: 'upload-failed',
  zipBytes: 4_096,
  zipDeleted: false,
  zipExists: true,
  systemWide: true,
  projectSlug: null,
  attemptsCount: 1,
  zipPath: '/tmp/synthetic/retry-bugreport.zip',
  retryable: true,
  degraded: false,
};

function installBridge(row: OkBugReportListRow = FAILED_ROW): { metadata: unknown }[] {
  const sends: { metadata: unknown }[] = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { cloudServer: CLOUD_SERVER },
      bugReport: {
        list: async () => ({ ok: true as const, reports: [row] }),
        send: async (request: { metadata: unknown }) => {
          sends.push(request);
          return { ok: true as const, reference: 'OK-SYNTH' };
        },
        delete: async () => ({ ok: true as const }),
      },
      shell: { showItemInFolder: async () => {}, openExternal: async () => {} },
    },
  });
  return sends;
}

afterEach(async () => {
  cleanup();
  await vi.waitFor(() => {
    expect(bugReportSendManager.getSnapshot().some((op) => op.status === 'sending')).toBe(false);
  });
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

test('Try again from a signed-in window sends the account email', async () => {
  const sends = installBridge();
  installShellClients();
  act(() =>
    showSignedInAccount({
      userId: 'reader',
      name: 'Reader',
      email: 'reader@example.test',
      image: null,
      imageSource: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
      deactivatedAt: null,
    }),
  );
  renderWithI18n(<BugReportHistoryList />);

  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  expect(sends).toHaveLength(1);
  expect(sends[0]?.metadata).toMatchObject({ email: 'reader@example.test' });
});

test('Try again while signed out sends no account email', async () => {
  const sends = installBridge();
  renderWithI18n(<BugReportHistoryList />);

  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  expect(sends).toHaveLength(1);
  expect(sends[0]?.metadata).not.toHaveProperty('email');
});

test('a degraded row renders as Unknown without breaking the list', async () => {
  installBridge({
    ...FAILED_ROW,
    state: 'unknown',
    degraded: true,
    bundleLevel: 'unknown',
    projectSlug: 'demo',
  });

  renderWithI18n(<BugReportHistoryList />);

  expect(await screen.findByText('Unknown')).toBeDefined();
  expect(screen.getByText('Untitled report')).toBeDefined();
});

test('a fallback title carries a tooltip too', async () => {
  installBridge({ ...FAILED_ROW, projectSlug: 'demo' });

  renderWithI18n(<BugReportHistoryList />);

  const title = await screen.findByText('Untitled report');
  expect(title.getAttribute('title')).toBe('Untitled report');
});

test('a row with no bundle size on record shows no size segment', async () => {
  installBridge({ ...FAILED_ROW, projectSlug: 'demo', zipBytes: 0, zipExists: false });

  renderWithI18n(<BugReportHistoryList />);

  await screen.findByText('Untitled report');
  expect(screen.queryByText('0 B')).toBeNull();
});
