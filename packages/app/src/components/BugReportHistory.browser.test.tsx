import type { OkBugReportListRow, OkBugReportSendResult } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { bugReportSendManager } from '@/lib/bug-report-send-manager';
import { queryClient } from '@/lib/data/query-client';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BugReportHistoryList, BugReportPreviousReports } from './BugReportHistory';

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

const SENT_ROW: OkBugReportListRow = {
  ...FAILED_ROW,
  state: 'sent',
  zipDeleted: true,
  zipExists: false,
  retryable: false,
};

interface BridgeLog {
  sends: { metadata: unknown }[];
  opened: string[];
}

function installBridge(
  rows: OkBugReportListRow[] = [FAILED_ROW],
  send: () => Promise<OkBugReportSendResult> = async () => ({
    ok: true as const,
    reference: 'OK-SYNTH',
  }),
): BridgeLog {
  const log: BridgeLog = { sends: [], opened: [] };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { cloudServer: CLOUD_SERVER },
      bugReport: {
        list: async () => ({ ok: true as const, reports: rows }),
        send: (request: { metadata: unknown }) => {
          log.sends.push(request);
          return send();
        },
        delete: async () => ({ ok: true as const }),
      },
      shell: {
        showItemInFolder: async () => {},
        openExternal: async (url: string) => {
          log.opened.push(url);
        },
      },
    },
  });
  return log;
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
  const { sends } = installBridge();
  installShellClients();
  act(() =>
    showSignedInAccount({
      id: 'reader',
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
  const { sends } = installBridge();
  renderWithI18n(<BugReportHistoryList />);

  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  expect(sends).toHaveLength(1);
  expect(sends[0]?.metadata).not.toHaveProperty('email');
});

test('a degraded row renders as Unknown without breaking the list', async () => {
  installBridge([
    {
      ...FAILED_ROW,
      state: 'unknown',
      degraded: true,
      bundleLevel: 'unknown',
      projectSlug: 'demo',
    },
  ]);

  renderWithI18n(<BugReportHistoryList />);

  expect(await screen.findByText('Unknown')).toBeDefined();
  expect(screen.getByText('Untitled report')).toBeDefined();
});

test('a fallback title carries a tooltip too', async () => {
  installBridge([{ ...FAILED_ROW, projectSlug: 'demo' }]);

  renderWithI18n(<BugReportHistoryList />);

  const title = await screen.findByText('Untitled report');
  expect(title.getAttribute('title')).toBe('Untitled report');
});

test('a row with no bundle size on record shows no size segment', async () => {
  installBridge([{ ...FAILED_ROW, projectSlug: 'demo', zipBytes: 0, zipExists: false }]);

  renderWithI18n(<BugReportHistoryList />);

  await screen.findByText('Untitled report');
  expect(screen.queryByText('0 B')).toBeNull();
});

test('a retry that resolves to the email-draft path leaves the draft unopened', async () => {
  const log = installBridge(
    [{ ...FAILED_ROW, id: 'e-bugreport.zip', zipPath: '/tmp/synthetic/e-bugreport.zip' }],
    async () => ({
      ok: false as const,
      reason: 'email-draft' as const,
      fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=x' },
    }),
  );

  renderWithI18n(<BugReportHistoryList />);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await vi.waitFor(() => {
    expect(bugReportSendManager.get('e-bugreport.zip')?.status).toBe('email-draft');
  });
  expect(log.opened).toEqual([]);
});

test('a sent row offers the support follow-up only when it carries a reference', async () => {
  const log = installBridge([
    { ...SENT_ROW, id: 'h-bugreport.zip', reference: 'OK-77' },
    { ...SENT_ROW, id: 'i-bugreport.zip' },
  ]);

  renderWithI18n(<BugReportHistoryList />);
  const followUps = await screen.findAllByLabelText('Email support about this report');
  expect(followUps).toHaveLength(1);

  await userEvent.click(followUps[0]);
  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-77']);
});

test('a titled row still drafts support mail with a title-free subject', async () => {
  const log = installBridge([
    {
      ...SENT_ROW,
      id: 'n2-bugreport.zip',
      note: 'Autosave stopped writing to disk',
      reference: 'OK-54',
    },
  ]);

  renderWithI18n(<BugReportHistoryList />);
  expect(await screen.findByText('Autosave stopped writing to disk')).toBeDefined();

  await userEvent.click(await screen.findByLabelText('Email support about this report'));

  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-54']);
});

test('the compose-step disclosure carries the same sent-row follow-up', async () => {
  const log = installBridge([{ ...SENT_ROW, id: 'k-bugreport.zip', reference: 'OK-31' }]);

  renderWithI18n(<BugReportPreviousReports />);
  await userEvent.click(await screen.findByRole('button', { name: /Previous reports/ }));
  await userEvent.click(await screen.findByLabelText('Email support about this report'));

  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-31']);
});
