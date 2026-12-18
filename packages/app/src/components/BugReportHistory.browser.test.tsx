import type { OkBugReportListRow, OkBugReportSendResult } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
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
  sendCalls: { zipPath: string; metadata: unknown }[];
  deleteCalls: string[];
  revealed: string[];
  opened: string[];
}

function installBridge(handlers: {
  reports: OkBugReportListRow[] | (() => OkBugReportListRow[] | Promise<OkBugReportListRow[]>);
  send?: () => Promise<OkBugReportSendResult>;
}): BridgeLog {
  const log: BridgeLog = {
    sendCalls: [],
    deleteCalls: [],
    revealed: [],
    opened: [],
  };
  const bridge = {
    bugReport: {
      list: async () => {
        const reports =
          typeof handlers.reports === 'function' ? await handlers.reports() : handlers.reports;
        return { ok: true as const, reports };
      },
      send: (request: { zipPath: string; metadata: unknown }) => {
        log.sendCalls.push(request);
        return handlers.send
          ? handlers.send()
          : Promise.resolve({ ok: true as const, reference: 'OK-9' });
      },
      delete: (id: string) => {
        log.deleteCalls.push(id);
        return Promise.resolve({ ok: true as const });
      },
    },
    shell: {
      showItemInFolder: (path: string) => {
        log.revealed.push(path);
        return Promise.resolve();
      },
      openExternal: (url: string) => {
        log.opened.push(url);
        return Promise.resolve();
      },
    },
  };
  vi.stubGlobal('okDesktop', { ...bridge, config: { cloudServer: CLOUD_SERVER } });
  return log;
}

function makeRow(overrides: Partial<OkBugReportListRow> & { id: string }): OkBugReportListRow {
  return {
    createdAt: '2026-07-15T18:30:00.000Z',
    bundleLevel: 'standard',
    state: 'generated',
    zipBytes: 4096,
    zipDeleted: false,
    zipExists: true,
    systemWide: false,
    projectSlug: 'demo',
    attemptsCount: 0,
    zipPath: `/Users/tester/.openknowledge/bug-reports/${overrides.id}`,
    retryable: true,
    degraded: false,
    ...overrides,
  };
}

function deferredSend() {
  let resolveSend: (result: OkBugReportSendResult) => void = () => {};
  return {
    send: () => {
      const { promise, resolve } = Promise.withResolvers<OkBugReportSendResult>();
      resolveSend = resolve;
      return promise;
    },
    finish: (result: OkBugReportSendResult) => resolveSend(result),
  };
}

afterEach(async () => {
  cleanup();
  await vi.waitFor(() => {
    expect(bugReportSendManager.getSnapshot().some((op) => op.status === 'sending')).toBe(false);
  });
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  vi.unstubAllGlobals();
});

test('Try again from a signed-in window sends the account email', async () => {
  const { sendCalls: sends } = installBridge({ reports: [FAILED_ROW] });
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
  const { sendCalls: sends } = installBridge({ reports: [FAILED_ROW] });
  renderWithI18n(<BugReportHistoryList />);

  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  expect(sends).toHaveLength(1);
  expect(sends[0]?.metadata).not.toHaveProperty('email');
});

test('a degraded row renders as Unknown without breaking the list', async () => {
  installBridge({
    reports: [
      {
        ...FAILED_ROW,
        state: 'unknown',
        degraded: true,
        bundleLevel: 'unknown',
        projectSlug: 'demo',
      },
    ],
  });

  renderWithI18n(<BugReportHistoryList />);

  expect(await screen.findByText('Unknown')).toBeDefined();
  expect(screen.getByText('Untitled report')).toBeDefined();
});

test('a fallback title carries a tooltip too', async () => {
  installBridge({ reports: [{ ...FAILED_ROW, projectSlug: 'demo' }] });

  renderWithI18n(<BugReportHistoryList />);

  const title = await screen.findByText('Untitled report');
  expect(title.getAttribute('title')).toBe('Untitled report');
});

test('a row with no bundle size on record shows no size segment', async () => {
  installBridge({
    reports: [{ ...FAILED_ROW, projectSlug: 'demo', zipBytes: 0, zipExists: false }],
  });

  renderWithI18n(<BugReportHistoryList />);

  await screen.findByText('Untitled report');
  expect(screen.queryByText('0 B')).toBeNull();
});

test('a retry that resolves to the email-draft path leaves the draft unopened', async () => {
  const log = installBridge({
    reports: [{ ...FAILED_ROW, id: 'e-bugreport.zip', zipPath: '/tmp/synthetic/e-bugreport.zip' }],
    send: async () => ({
      ok: false as const,
      reason: 'email-draft' as const,
      fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=x' },
    }),
  });

  renderWithI18n(<BugReportHistoryList />);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await vi.waitFor(() => {
    expect(bugReportSendManager.get('e-bugreport.zip')?.status).toBe('email-draft');
  });
  expect(log.opened).toEqual([]);
});

test('a sent row offers the support follow-up only when it carries a reference', async () => {
  const log = installBridge({
    reports: [
      { ...SENT_ROW, id: 'h-bugreport.zip', reference: 'OK-77' },
      { ...SENT_ROW, id: 'i-bugreport.zip' },
    ],
  });

  renderWithI18n(<BugReportHistoryList />);
  const followUps = await screen.findAllByLabelText('Email support about this report');
  expect(followUps).toHaveLength(1);

  await userEvent.click(followUps[0]);
  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-77']);
});

test('a titled row still drafts support mail with a title-free subject', async () => {
  const log = installBridge({
    reports: [
      {
        ...SENT_ROW,
        id: 'n2-bugreport.zip',
        note: 'Autosave stopped writing to disk',
        reference: 'OK-54',
      },
    ],
  });

  renderWithI18n(<BugReportHistoryList />);
  expect(await screen.findByText('Autosave stopped writing to disk')).toBeDefined();

  await userEvent.click(await screen.findByLabelText('Email support about this report'));

  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-54']);
});

test('the compose-step disclosure carries the same sent-row follow-up', async () => {
  const log = installBridge({
    reports: [{ ...SENT_ROW, id: 'k-bugreport.zip', reference: 'OK-31' }],
  });

  renderWithI18n(<BugReportPreviousReports />);
  await userEvent.click(await screen.findByRole('button', { name: /Previous reports/ }));
  await userEvent.click(await screen.findByLabelText('Email support about this report'));

  expect(log.opened).toEqual(['mailto:support@openknowledge.com?subject=Bug%20report%20OK-31']);
});

describe('BugReportHistoryList', () => {
  test('renders each report with its state badge, reference, and failure reason', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'a-bugreport.zip',
          state: 'sent',
          reference: 'OK-42',
          zipDeleted: true,
          zipExists: false,
          retryable: false,
        }),
        makeRow({
          id: 'b-bugreport.zip',
          state: 'upload-failed',
          lastError: { reason: 'complete-rejected: 503', at: 'x' },
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    expect(await screen.findByText('Sent')).toBeDefined();
    expect(screen.getByText('OK-42')).toBeDefined();
    expect(screen.getByText('Failed')).toBeDefined();
    expect(screen.getByText('complete-rejected: 503')).toBeDefined();
  });

  test('shows the empty state with a Report-a-bug CTA that fires the callback', async () => {
    installBridge({ reports: [] });
    let cta = 0;

    renderWithI18n(<BugReportHistoryList onReportABug={() => (cta += 1)} />);

    expect(await screen.findByText('No bug reports yet.')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Report a bug' }));
    expect(cta).toBe(1);
  });

  test('Retry resends the existing bundle with reconstructed send metadata', async () => {
    const log = installBridge({
      reports: [
        makeRow({
          id: 'd-bugreport.zip',
          state: 'upload-failed',
          bundleLevel: 'full',
          systemWide: true,
          projectSlug: null,
          lastError: { reason: 'offline', at: 'x' },
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(log.sendCalls).toHaveLength(1);
    expect(log.sendCalls[0]).toEqual({
      zipPath: '/Users/tester/.openknowledge/bug-reports/d-bugreport.zip',
      metadata: { level: 'full', systemWide: true, projectSlug: null },
    });
  });

  test('Reveal opens the zip location and Delete removes by id', async () => {
    const log = installBridge({
      reports: [makeRow({ id: 'f-bugreport.zip', state: 'generated' })],
    });

    renderWithI18n(<BugReportHistoryList />);
    await userEvent.click(await screen.findByLabelText('Reveal in Finder'));
    expect(log.revealed).toEqual(['/Users/tester/.openknowledge/bug-reports/f-bugreport.zip']);

    await userEvent.click(screen.getByLabelText('Delete report'));
    expect(log.deleteCalls).toEqual(['f-bugreport.zip']);
  });

  test('an open pane flips a row to its terminal badge when a background send lands', async () => {
    let landed = false;
    const pending = deferredSend();
    installBridge({
      reports: () => [
        makeRow({
          id: 'g-bugreport.zip',
          state: landed ? 'sent' : 'uploading',
          ...(landed ? { reference: 'OK-77' } : {}),
          retryable: false,
        }),
      ],
      send: pending.send,
    });

    renderWithI18n(<BugReportHistoryList />);
    expect(await screen.findByText('Sending')).toBeDefined();

    bugReportSendManager.startBugReportSend({
      kind: 'history-row',
      row: makeRow({ id: 'g-bugreport.zip', state: 'uploading' }),
    });
    landed = true;
    pending.finish({ ok: true, reference: 'OK-77' });

    expect(await screen.findByText('Sent')).toBeDefined();
    expect(screen.queryByText('Sending')).toBeNull();
  });

  test('Retry on a report this window is already sending issues no second send', async () => {
    const pending = deferredSend();
    const log = installBridge({
      reports: [makeRow({ id: 'j-bugreport.zip', state: 'upload-failed' })],
      send: pending.send,
    });

    renderWithI18n(<BugReportHistoryList />);
    const retry = await screen.findByRole('button', { name: 'Try again' });

    try {
      bugReportSendManager.startBugReportSend({
        kind: 'history-row',
        row: makeRow({ id: 'j-bugreport.zip', state: 'upload-failed' }),
      });
      await vi.waitFor(() => {
        expect(log.sendCalls).toHaveLength(1);
      });

      await userEvent.click(retry);
      expect(log.sendCalls).toHaveLength(1);
    } finally {
      pending.finish({ ok: true, reference: 'OK-3' });
    }
    await vi.waitFor(() => {
      expect(bugReportSendManager.get('j-bugreport.zip')?.status).toBe('sent');
    });
  });

  test('a list reply that lost the race cannot overwrite the newer one', async () => {
    const replies: Array<(rows: OkBugReportListRow[]) => void> = [];
    const pending = deferredSend();
    installBridge({
      reports: () =>
        new Promise<OkBugReportListRow[]>((resolve) => {
          replies.push(resolve);
        }),
      send: pending.send,
    });

    renderWithI18n(<BugReportHistoryList />);
    await vi.waitFor(() => {
      expect(replies).toHaveLength(1);
    });

    bugReportSendManager.startBugReportSend({
      kind: 'history-row',
      row: makeRow({ id: 'l-bugreport.zip', state: 'uploading' }),
    });
    pending.finish({ ok: true, reference: 'OK-5' });
    await vi.waitFor(() => {
      expect(replies).toHaveLength(2);
    });

    replies[1]([
      makeRow({
        id: 'l-bugreport.zip',
        state: 'sent',
        reference: 'OK-5',
        zipExists: false,
        retryable: false,
      }),
    ]);
    expect(await screen.findByText('Sent')).toBeDefined();

    await act(async () => {
      replies[0]([makeRow({ id: 'l-bugreport.zip', state: 'uploading', retryable: false })]);
    });
    expect(screen.getByText('Sent')).toBeDefined();
    expect(screen.queryByText('Sending')).toBeNull();
  });

  test('renders an error state when the bridge is absent', async () => {
    vi.stubGlobal('okDesktop', undefined);
    renderWithI18n(<BugReportHistoryList />);
    expect(await screen.findByText("Couldn't load your bug reports.")).toBeDefined();
  });
});

describe('report row titles', () => {
  test('a row carrying a note is titled by the note first useful line', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'n1-bugreport.zip',
          note: 'The editor froze after I pasted a large table\nSteps: paste, wait',
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    expect(await screen.findByText('The editor froze after I pasted a large table')).toBeDefined();
    expect(screen.queryByText(/Steps: paste, wait/)).toBeNull();
  });
});

describe('report row list semantics', () => {
  test('the reports render as a list, each item leading with its title', async () => {
    installBridge({
      reports: [
        makeRow({ id: 's1-bugreport.zip', note: 'Sync hangs on a large vault' }),
        makeRow({ id: 's2-bugreport.zip', note: 'Paste of a wide table locks the editor' }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent?.startsWith('Sync hangs on a large vault')).toBe(true);
    expect(items[1]?.textContent?.startsWith('Paste of a wide table locks the editor')).toBe(true);
  });
});

describe('report row title fallbacks', () => {
  test('a row with no project and no note is untitled, before and after a retry synthesizes a sidecar', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'f2-bugreport.zip',
          projectSlug: null,
          systemWide: true,
          bundleLevel: 'unknown',
        }),
      ],
    });

    const { unmount } = renderWithI18n(<BugReportHistoryList />);
    expect(await screen.findByText('Untitled report')).toBeDefined();
    unmount();

    installBridge({
      reports: [
        makeRow({
          id: 'f2-bugreport.zip',
          state: 'sent',
          reference: 'OK-12',
          projectSlug: null,
          systemWide: true,
          bundleLevel: 'standard',
          retryable: false,
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);
    expect(await screen.findByText('Untitled report')).toBeDefined();
  });

  test('a row whose send is in flight is still titled by its own note', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'f3-bugreport.zip',
          state: 'uploading',
          note: 'Search returns nothing after a rename',
          retryable: false,
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    expect(await screen.findByText('Search returns nothing after a rename')).toBeDefined();
    expect(screen.getByText('Sending')).toBeDefined();
  });

  test('the title exposes its full string as a tooltip and resolves its own direction', async () => {
    const note =
      'The editor froze after I pasted a large table and stayed frozen for about thirty seconds';
    installBridge({ reports: [makeRow({ id: 'f4-bugreport.zip', note })] });

    renderWithI18n(<BugReportHistoryList />);

    const title = await screen.findByText(note);
    expect(title.getAttribute('title')).toBe(note);
    expect(title.getAttribute('dir')).toBe('auto');
  });
});

describe('report row metadata line', () => {
  test('a sent row with a reference still shows its bundle size', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'm1-bugreport.zip',
          state: 'sent',
          reference: 'OK-42',
          zipDeleted: true,
          zipExists: false,
          retryable: false,
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    expect(await screen.findByText('4 KB')).toBeDefined();
    expect(screen.getByText('OK-42')).toBeDefined();
  });

  test('an upload-failed row shows its size alongside the failure reason', async () => {
    installBridge({
      reports: [
        makeRow({
          id: 'm2-bugreport.zip',
          state: 'upload-failed',
          lastError: { reason: 'complete-rejected: 503', at: 'x' },
        }),
      ],
    });

    renderWithI18n(<BugReportHistoryList />);

    expect(await screen.findByText('4 KB')).toBeDefined();
    expect(screen.getByText('complete-rejected: 503')).toBeDefined();
  });
});

describe('BugReportPreviousReports', () => {
  test('renders nothing when there is no history to disclose', async () => {
    const reports = vi.fn(() => []);
    installBridge({ reports });

    const { container } = renderWithI18n(<BugReportPreviousReports />);
    await waitFor(() => {
      expect(reports).toHaveBeenCalled();
    });

    expect(container.textContent).toBe('');
  });

  test('discloses the count collapsed, and the rows once expanded', async () => {
    installBridge({
      reports: [
        makeRow({ id: 'a-bugreport.zip', state: 'upload-failed' }),
        makeRow({ id: 'b-bugreport.zip', state: 'generated' }),
      ],
    });

    renderWithI18n(<BugReportPreviousReports />);
    const trigger = await screen.findByRole('button', { name: /Previous reports/ });
    expect(trigger.textContent).toContain('(2)');
    expect(screen.queryByLabelText('Reveal in Finder')).toBeNull();

    await userEvent.click(trigger);

    expect(await screen.findAllByLabelText('Reveal in Finder')).toHaveLength(2);
  });

  test('the disclosure renders the same titled list rows as the standalone pane', async () => {
    installBridge({
      reports: [makeRow({ id: 'p1-bugreport.zip', note: 'Search returns stale results' })],
    });

    renderWithI18n(<BugReportPreviousReports />);
    await userEvent.click(await screen.findByRole('button', { name: /Previous reports/ }));

    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent?.startsWith('Search returns stale results')).toBe(true);
  });

  test('renders nothing when the bridge is absent', async () => {
    vi.stubGlobal('okDesktop', undefined);
    const { container } = renderWithI18n(<BugReportPreviousReports />);
    await waitFor(() => {
      expect(container.textContent).toBe('');
    });
  });
});
