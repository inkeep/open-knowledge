import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportCreateResult,
  OkBugReportScreenshot,
  OkBugReportSendResult,
  ReportBundleSummary,
} from '@inkeep/openknowledge-core';
import type { OkBugReportSendInput } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUserEvent, page } from 'vitest/browser';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { BUG_REPORT_NO_CAPTURE, type BugReportCapture } from '@/lib/bug-report-capture';
import { bugReportSendManager } from '@/lib/bug-report-send-manager';
import { contactEmailStore } from '@/lib/contact-email-store';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import {
  bindPageAccount,
  endPageAccountChange,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugDialog } from './ReportBugDialog';
import type { ReportBugAgentChat, ReportBugCrashContext } from './ReportBugDialogBody';

const ZIP_PATH = '/Users/tester/.openknowledge/bug-reports/2026-07-10T00-00-00-bugreport.zip';
const SUMMARY: ReportBundleSummary = {
  level: 'standard',
  systemWide: false,
  projectSlug: 'demo-project',
  logSelection: 'matched',
  files: ['sysinfo.json', 'local-logs/server-current.jsonl'],
  redactions: [],
  redactedLineCount: 0,
  generatedAt: '2026-07-10T00:00:00.000Z',
};
const CREATE_OK: OkBugReportCreateResult = {
  ok: true,
  zipPath: ZIP_PATH,
  zipSizeBytes: 7130316,
  summary: SUMMARY,
};
const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  width: 1200,
  height: 800,
};
const WITH_SCREENSHOT: BugReportCapture = { screenshot: SCREENSHOT, pointerMarked: false };
const THREAD_ID = '0f5c0c0b-f439-4e49-84d6-6a6a97d675c6';
const BOOT_INVITE: OkBugReportCrashDetectedEvent = {
  eventId: 'boot:1751871600000',
  kind: 'boot',
  context: { dirtyShutdown: true, newMinidumps: 1 },
  minidumpAvailable: true,
};
const SHARE_EMAIL = 'Share your email for followups';

async function openWhatsSent(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: "What's sent" }));
  return screen.findByRole('dialog', { name: 'Sent with every report' });
}

type CreateRequest = {
  level: 'standard' | 'full';
  note?: string;
  includeCrashDump?: boolean;
  includeScreenshot?: boolean;
  attachments?: { contentType: string; bytes: Uint8Array }[];
  agentChatThreadId?: string;
  crashEventId?: string;
};

interface BridgeLog {
  createCalls: CreateRequest[];
  sendCalls: OkBugReportSendInput[];
  revealed: string[];
  opened: string[];
  crashDumpAvailabilityCalls: number;
}

function installBridge(
  handlers: {
    create?: (request: CreateRequest) => Promise<OkBugReportCreateResult>;
    send?: (request: OkBugReportSendInput) => Promise<OkBugReportSendResult>;
    crashDumpAvailability?: () => Promise<{ available: boolean }>;
    platform?: string;
    cliCommandName?: string;
    cloudServer?: CloudServer;
  } = {},
): BridgeLog {
  const log: BridgeLog = {
    createCalls: [],
    sendCalls: [],
    revealed: [],
    opened: [],
    crashDumpAvailabilityCalls: 0,
  };
  const availability = handlers.crashDumpAvailability;
  const bridge = {
    ...(handlers.cloudServer ? { config: { cloudServer: handlers.cloudServer } } : {}),
    platform: handlers.platform ?? 'darwin',
    cliCommandName: handlers.cliCommandName,
    bugReport: {
      create: (request: CreateRequest) => {
        log.createCalls.push(request);
        return handlers.create ? handlers.create(request) : Promise.resolve(CREATE_OK);
      },
      send: (request: OkBugReportSendInput) => {
        log.sendCalls.push(request);
        return handlers.send
          ? handlers.send(request)
          : Promise.resolve({ ok: true as const, reference: 'OK-8H3KQD' });
      },
      ...(availability
        ? {
            crashDumpAvailability: () => {
              log.crashDumpAvailabilityCalls += 1;
              return availability();
            },
          }
        : {}),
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
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: bridge });
  return log;
}

async function renderDialog(
  props: {
    systemWide?: boolean;
    crashContext?: ReportBugCrashContext;
    crashInvite?: OkBugReportCrashDetectedEvent;
    agentChat?: ReportBugAgentChat;
    capture?: BugReportCapture;
  } = {},
) {
  const { capture = BUG_REPORT_NO_CAPTURE, ...dialogProps } = props;
  const closeCalls = { count: 0 };
  let setHostOpen: ((open: boolean) => void) | null = null;
  function Host() {
    const [open, setOpen] = useState(true);
    useEffect(() => {
      setHostOpen = setOpen;
    }, []);
    return (
      <TooltipProvider>
        <ReportBugDialog
          capture={open ? capture : null}
          onClose={() => {
            closeCalls.count += 1;
            setOpen(false);
          }}
          {...dialogProps}
        />
      </TooltipProvider>
    );
  }
  renderWithI18n(<Host />);
  await screen.findByRole('dialog', {}, { timeout: 15_000 });
  return {
    closeCalls,
    reopen: () =>
      act(() => {
        setHostOpen?.(true);
      }),
  };
}

function noteBox(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: /what happened/i });
}

function checkbox(name: string | RegExp) {
  return screen.getByRole('checkbox', { name });
}

function itemRow(name: string): HTMLElement {
  const row = checkbox(name).closest<HTMLElement>('[data-consent-item]');
  if (row === null) throw new Error(`${name} is not a consent item row`);
  return row;
}

async function createReport(note?: string) {
  if (note !== undefined) await userEvent.type(noteBox(), note);
  await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
  await screen.findByRole('heading', { name: 'Review your report' });
}

function pasteImage(target: Element): ClipboardEvent {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(['png'], 'image.png', { type: 'image/png' }));
  const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function withBundled(...extra: string[]): () => Promise<OkBugReportCreateResult> {
  return () =>
    Promise.resolve({ ...CREATE_OK, summary: { ...SUMMARY, files: [...SUMMARY.files, ...extra] } });
}

const displayMedia = Object.getOwnPropertyDescriptor(MediaDevices.prototype, 'getDisplayMedia');

beforeEach(() => {
  Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', {
    configurable: true,
    value: undefined,
  });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await vi.waitFor(() => {
    expect(bugReportSendManager.getSnapshot().some((op) => op.status === 'sending')).toBe(false);
  });
  contactEmailStore.forget();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  if (displayMedia !== undefined)
    Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', displayMedia);
});

describe('ReportBugDialog', () => {
  test('compose offers an optional note, lists what every report includes, and explains the optional detail', async () => {
    installBridge();
    await renderDialog();

    expect(screen.getByRole('heading', { name: 'Report a bug' })).not.toBeNull();
    const note = screen.getByRole('textbox', { name: /what happened\? \(optional\)/i });
    expect(note.getAttribute('placeholder')).toBe(
      'e.g. The editor froze after I pasted a large table',
    );

    const included = await openWhatsSent();
    expect(within(included).getByText('Earlier bug reports')).not.toBeNull();
    expect(
      within(included).getByText(
        'Notes from your last 25 bug reports on this computer. You can see them in Bug report history.',
      ),
    ).not.toBeNull();
    expect(within(included).getByText('Logs & system info')).not.toBeNull();
    expect(
      within(included).getByText(
        'OpenKnowledge logs from this computer. They can include the names of your documents, files and folders.',
      ),
    ).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Sent with every report' })).toBeNull(),
    );

    const optional = screen.getByRole('group', { name: 'Add more detail' });
    const diagnostics = within(optional).getByRole('checkbox', { name: 'Detailed diagnostics' });
    expect(diagnostics.getAttribute('aria-disabled')).not.toBe('true');
    expect(
      within(optional).getByText(
        'Adds telemetry, server state and runtime details when available. Credentials are removed, but document names can appear.',
      ),
    ).not.toBeNull();
    expect(
      screen.queryByText(/OpenKnowledge logs from this computer, including other brains/),
    ).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: "What's included" }));
    expect(diagnostics.getAttribute('aria-checked')).toBe('false');
    const whatsIncluded = await screen.findByRole('dialog', { name: "What's included" });
    expect(
      within(whatsIncluded).getByText(
        'OpenKnowledge logs from this computer, including other brains.',
      ),
    ).not.toBeNull();
    expect(
      within(whatsIncluded).getByText(
        'Crash and low-memory reports from the past week, with your account uid and Mac model.',
      ),
    ).not.toBeNull();
    expect(
      within(whatsIncluded)
        .getByRole('link', { name: /Full details/ })
        .getAttribute('href'),
    ).toBe(
      'https://openknowledge.ai/docs/reference/what-openknowledge-writes#what-leaves-your-machine',
    );

    expect(screen.getByRole('button', { name: 'Cancel' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Create report' })).not.toBeNull();
  });

  test('omits the macOS crash-report sentence off macOS', async () => {
    installBridge({ platform: 'win32' });
    await renderDialog();
    await userEvent.click(screen.getByRole('button', { name: "What's included" }));

    expect(
      screen.getByText(/OpenKnowledge logs from this computer, including other brains/),
    ).not.toBeNull();
    expect(screen.queryByText(/with your account uid and Mac model/)).toBeNull();
  });

  test.each([
    ['darwin', /From macOS/],
    ['linux', /From Linux/],
    ['win32', /From Windows/],
  ])('shows only the %s operating-system records sentence', async (platform, own) => {
    installBridge({ platform });
    await renderDialog();
    await userEvent.click(screen.getByRole('button', { name: "What's included" }));

    const sentences = [/From macOS/, /From Linux/, /From Windows/];
    for (const sentence of sentences) {
      if (sentence.source === own.source) expect(screen.getByText(sentence)).not.toBeNull();
      else expect(screen.queryByText(sentence)).toBeNull();
    }
  });

  test('a system-wide report says up front that no brain server logs are included', async () => {
    installBridge();
    await renderDialog({ systemWide: true });

    const included = await openWhatsSent();
    expect(
      within(included).getByText(
        'Notes from your last 25 bug reports on this computer. You can see them in Bug report history.',
      ),
    ).not.toBeNull();
    expect(
      within(included).getByText(
        'OpenKnowledge logs from this computer. They can include the names of your documents, files and folders. No brain is open, so brain server logs are not included.',
      ),
    ).not.toBeNull();
  });

  test('a cloud brain in the desktop app says its server logs are not included', async () => {
    const server = parseCloudServer('https://cloud.example');
    const brainId = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
    if (server === undefined || brainId === undefined)
      throw new Error('a fixture value was refused');
    installBridge({ cloudServer: server });
    onTestFinished(() => switchBrainScope(getBrainScope()));
    act(() =>
      enterBrain({
        brain: {
          host: 'cloud',
          account: { server, accountId: 'account-a' },
          workspaceId: 'workspace',
          brainId,
        },
        name: 'Cloud brain',
      }),
    );
    await renderDialog();

    const included = await openWhatsSent();
    const logs = included.querySelector('[data-consent-item="appLogs"]');
    expect(logs?.querySelector('dt')?.textContent).toBe('Logs & system info');
    expect(logs?.querySelector('dd')?.textContent).toBe(
      'OpenKnowledge logs from this computer. They can include the names of your documents, files and folders. Desktop app logs only. This brain runs in the cloud, so its server logs are not included.',
    );
  });

  test('a report from OpenKnowledge Cloud in the browser lists no earlier bug reports', async () => {
    await renderDialog();

    const included = await openWhatsSent();
    expect(within(included).getByText('Recent errors and warnings')).not.toBeNull();
    expect(within(included).queryByText('Earlier bug reports')).toBeNull();
    expect(screen.queryByText(/earlier bug reports/)).toBeNull();
    expect(within(included).queryByText('Logs & system info')).toBeNull();
  });

  test('creating a report builds a standard bundle with the note and shows the review card for the exact zip', async () => {
    const log = installBridge();
    await renderDialog();

    await createReport('The editor froze');

    expect(log.createCalls).toEqual([{ level: 'standard', note: 'The editor froze' }]);
    expect(
      screen.getByText("Take a look if you'd like. This exact file is what we receive."),
    ).not.toBeNull();
    expect(screen.getByText('2026-07-10T00-00-00-bugreport.zip')).not.toBeNull();
    expect(screen.getByText(/6\.8 MB · secrets redacted · 2 files/)).not.toBeNull();
    expect(
      screen.getByText(
        'Sent privately to the OpenKnowledge team, along with your note and app version. Never posted publicly.',
      ),
    ).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' }));
    expect(log.revealed).toEqual([ZIP_PATH]);
  });

  test('back from review returns to compose with the note intact', async () => {
    installBridge();
    await renderDialog();
    await createReport('my draft note');

    await userEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(noteBox().value).toBe('my draft note');
  });

  test('Send hands the reviewed zip to the background send manager and closes the dialog', async () => {
    const send = Promise.withResolvers<OkBugReportSendResult>();
    const log = installBridge({ send: () => send.promise });
    const { closeCalls } = await renderDialog();
    await createReport('upload me');

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(closeCalls.count).toBe(1);
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(log.sendCalls).toEqual([
      {
        zipPath: ZIP_PATH,
        metadata: {
          level: 'standard',
          systemWide: false,
          projectSlug: 'demo-project',
          note: 'upload me',
        },
        includeScreenshot: false,
        includeAttachments: false,
      },
    ]);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('Uploading securely')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sending report' })).toBeNull();

    await act(async () => {
      send.resolve({ ok: true, reference: 'OK-8H3KQD' });
      await Promise.resolve();
    });

    expect(screen.queryByDisplayValue('OK-8H3KQD')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test.each([
    [
      'a failed upload',
      {
        ok: false as const,
        reason: 'send-failed' as const,
        fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=OpenKnowledge%20bug' },
      },
    ],
    [
      'the no-intake email default',
      {
        ok: false as const,
        reason: 'email-draft' as const,
        fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=OpenKnowledge%20bug' },
      },
    ],
  ])(
    '%s resolves outside the dialog: no terminal phase, no reopen, no draft',
    async (_, result) => {
      const log = installBridge({ send: () => Promise.resolve(result) });
      const { closeCalls } = await renderDialog();
      await createReport('still my note');

      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => {
        expect(log.sendCalls).toHaveLength(1);
      });

      expect(closeCalls.count).toBe(1);
      await vi.waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      expect(screen.queryByRole('heading', { name: "Couldn't send the report" })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Send your report by email' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Thanks for the report!' })).toBeNull();
      expect(log.opened).toEqual([]);
    },
  );

  test('Escape closes the dialog from review, and review keeps its close button', async () => {
    installBridge();
    const { closeCalls } = await renderDialog();
    await createReport();

    expect(screen.getByRole('button', { name: 'Close' })).not.toBeNull();

    await userEvent.keyboard('{Escape}');

    expect(closeCalls.count).toBe(1);
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  test('a non-Send close keeps the note, but every Detailed tick starts over on reopen', async () => {
    installBridge();
    const { reopen } = await renderDialog();
    await userEvent.type(noteBox(), 'half-written thought');
    await userEvent.click(checkbox('Detailed diagnostics'));

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    reopen();
    await screen.findByRole('dialog');

    expect(noteBox().value).toBe('half-written thought');
    expect(checkbox('Detailed diagnostics').getAttribute('aria-checked')).toBe('false');
  });

  test('sending spends the draft: reopening after a Send starts from an empty form with every option unticked', async () => {
    const log = installBridge();
    const { reopen } = await renderDialog({ agentChat: { threadId: THREAD_ID } });
    await userEvent.click(checkbox('Detailed diagnostics'));
    await userEvent.click(checkbox(/This conversation/));
    await createReport('this one is going out');

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => {
      expect(log.sendCalls).toHaveLength(1);
    });
    reopen();
    await screen.findByRole('dialog');

    expect(noteBox().value).toBe('');
    expect(checkbox('Detailed diagnostics').getAttribute('aria-checked')).toBe('false');
    expect(checkbox(/This conversation/).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('heading', { name: 'Report a bug' })).not.toBeNull();
  });

  test('a crash context recommends detailed diagnostics without ticking it and folds the context into the note on create and send', async () => {
    const log = installBridge();
    await renderDialog({
      crashContext: { source: 'document view', documentPath: 'alpha.md', errorMessage: 'boom' },
    });

    expect(within(itemRow('Detailed diagnostics')).getByText('Recommended')).not.toBeNull();
    expect(checkbox('Detailed diagnostics').getAttribute('aria-checked')).toBe('false');
    expect(
      screen.getByText(
        "Error details are included in the report. The document's name is included only with detailed diagnostics.",
      ),
    ).not.toBeNull();

    await createReport('It crashed while I typed');

    const note = 'It crashed while I typed\n\nCrash source: document view\nError: boom';
    expect(log.createCalls).toEqual([{ level: 'standard', note }]);

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => {
      expect(log.sendCalls).toHaveLength(1);
    });
    expect(log.sendCalls[0]?.metadata.note).toBe(note);
  });

  test('a crash context names the document only when detailed diagnostics is ticked', async () => {
    const log = installBridge();
    await renderDialog({
      crashContext: { source: 'document view', documentPath: 'alpha.md', errorMessage: 'boom' },
    });

    await userEvent.click(checkbox('Detailed diagnostics'));
    await createReport();

    expect(log.createCalls).toEqual([
      { level: 'full', note: 'Crash source: document view\nDocument: alpha.md\nError: boom' },
    ]);
  });

  test("a crash context folds React's component stack into the note, capped", async () => {
    const log = installBridge();
    const frames = Array.from(
      { length: 27 },
      (_, i) => `    at Component${i} (/Users/someone/OpenKnowledge.app/bundle.js:1:${i})`,
    );
    await renderDialog({
      crashContext: {
        source: 'app shell',
        errorMessage: 'Minified React error #185',
        componentStack: `\n${frames.join('\n')}\n`,
      },
    });

    await createReport('it crashed');

    const note = log.createCalls[0]?.note ?? '';
    expect(note).toContain('Component stack:');
    expect(note).toContain('at Component0 (bundle.js:1:0)');
    expect(note).toContain('at Component24 (bundle.js:1:24)');
    expect(note).not.toContain('/Users/');
    expect(note).not.toContain('at Component25');
    expect(note).toContain('... 2 more frame(s) omitted');
  });

  test('a crash context without a component stack keeps the note unchanged', async () => {
    const log = installBridge();
    await renderDialog({ crashContext: { source: 'app shell', errorMessage: 'boom' } });

    await createReport('it crashed');

    expect(log.createCalls[0]?.note).toBe('it crashed\n\nCrash source: app shell\nError: boom');
  });

  test('a failed create surfaces the error with the CLI fallback and stays in compose', async ({
    onTestFinished,
  }) => {
    const failure = 'zip destination not writable';
    const log = installBridge({
      create: () => Promise.resolve({ ok: false, error: failure }),
    });
    toast.clearAll();
    renderWithI18n(<BaseToaster />);
    onTestFinished(() => toast.clearAll());
    await renderDialog();

    const dialog = page.getByRole('dialog', { name: 'Report a bug' });
    await dialog.getByRole('button', { name: 'Create report' }).click();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't create the report");
    expect(alert.textContent).toContain(failure);
    expect(alert.textContent).toContain(
      'You can also create one from a terminal with openknowledge bug-report.',
    );
    expect(screen.getByRole('heading', { name: 'Report a bug' })).not.toBeNull();

    const tray = page.getByRole('region', { name: 'Notifications' });
    const companion = tray.getByRole('dialog', { name: 'There was a problem' });
    const companionMessage = companion.getByText(failure, { exact: true });
    await expect.element(companionMessage).toBeVisible();
    expect(shownNotices()).toMatchObject([{ title: failure }]);
    expect(companion.element()).toHaveAttribute('aria-live', 'off');
    expect(companionMessage.element().closest('[aria-hidden="true"]')).not.toBeNull();

    const note = noteBox();
    const copy = dialog.getByRole('button', { name: 'Copy message' });
    note.focus();
    expect(note).toHaveFocus();
    await browserUserEvent.tab({ shift: true });
    expect(copy.element()).toHaveFocus();
    expect(log.sendCalls).toHaveLength(0);
  });

  test.each(['openknowledge-beta', 'openknowledge-cloud'])(
    'a failed desktop report suggests %s bug-report',
    async (cliCommandName) => {
      installBridge({
        create: () => Promise.resolve({ ok: false, error: 'zip destination not writable' }),
        cliCommandName,
      });
      await renderDialog();

      await userEvent.click(screen.getByRole('button', { name: 'Create report' }));

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('zip destination not writable');
      expect(alert.textContent).toContain(
        `You can also create one from a terminal with ${cliCommandName} bug-report.`,
      );
    },
  );

  test('a crash invite reskins compose: banner, crash note label, the crash dump offer, Not now', async () => {
    installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    expect(screen.getByText('OpenKnowledge quit unexpectedly last time.')).not.toBeNull();
    expect(
      screen.getByText('A report helps us find the cause. Nothing is sent until you review it.'),
    ).not.toBeNull();
    const note = screen.getByRole('textbox', { name: /what were you doing\? \(optional\)/i });
    expect(note.getAttribute('placeholder')).toBe(
      'e.g. Switching to another brain while a sync was running',
    );
    expect(
      within(itemRow('Crash dump')).getByText(
        "A memory snapshot from the crash, and the artifact that helps us most. It can contain document content and can't be redacted.",
      ),
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Not now' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  test('crash-invite create folds the crash details in and leaves the dump out until ticked', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });

    expect(log.createCalls).toEqual([
      {
        level: 'standard',
        note: 'Crash source: previous session ended without a clean quit\nCrash event: boot:1751871600000',
        includeCrashDump: false,
      },
    ]);
  });

  test('a ticked crash dump rides the crash-invite create', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    await userEvent.click(checkbox('Crash dump'));
    await createReport();

    expect(log.createCalls[0]).toMatchObject({
      includeCrashDump: true,
      crashEventId: 'boot:1751871600000',
    });
  });

  test('unticking the crash dump again leaves it out of the report', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    await userEvent.click(checkbox('Crash dump'));
    await userEvent.click(checkbox('Crash dump'));
    expect(checkbox('Crash dump').getAttribute('aria-checked')).toBe('false');
    await createReport();

    expect(log.createCalls[0]?.includeCrashDump).toBe(false);
  });

  test('a report opened outside an agent chat offers no conversation to include', async () => {
    const log = installBridge();
    await renderDialog();

    expect(screen.queryByRole('checkbox', { name: /This conversation/ })).toBeNull();
    await createReport();
    expect(log.createCalls[0]).not.toHaveProperty('agentChatThreadId');
  });

  test('a report carrying the conversation is not labeled as carrying an unredacted crash dump', async () => {
    installBridge({
      create: withBundled(
        `extra/agent-chat/${THREAD_ID}.ndjson`,
        `extra/agent-chat/${THREAD_ID}.meta.json`,
      ),
    });
    await renderDialog({ agentChat: { threadId: THREAD_ID } });
    await userEvent.click(checkbox(/This conversation/));
    await createReport();

    expect(screen.getByText(/6\.8 MB · secrets redacted · 4 files/)).not.toBeNull();
    expect(screen.queryByText(/crash dump not redacted/)).toBeNull();
    expect(screen.queryByText("The conversation couldn't be added to this report.")).toBeNull();
  });

  test('a crash dump bundled beside the conversation still qualifies the redaction claim', async () => {
    installBridge({
      create: withBundled(`extra/agent-chat/${THREAD_ID}.ndjson`, 'extra/renderer.dmp'),
    });
    await renderDialog({ agentChat: { threadId: THREAD_ID } });
    await userEvent.click(checkbox(/This conversation/));
    await createReport();

    expect(
      screen.getByText(/6\.8 MB · secrets redacted · 4 files · crash dump not redacted/),
    ).not.toBeNull();
  });

  test('the review step says so when a ticked conversation could not be added', async () => {
    installBridge();
    await renderDialog({ agentChat: { threadId: THREAD_ID } });
    await userEvent.click(checkbox(/This conversation/));
    await createReport();

    expect(screen.getByText("The conversation couldn't be added to this report.")).not.toBeNull();
  });

  test('an unticked conversation is not reported as missing from the review', async () => {
    installBridge();
    await renderDialog({ agentChat: { threadId: THREAD_ID } });
    await createReport();

    expect(screen.queryByText("The conversation couldn't be added to this report.")).toBeNull();
  });

  test('the review step says so when a ticked crash dump could not be added', async () => {
    installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });
    await userEvent.click(checkbox('Crash dump'));
    await createReport();

    expect(screen.getByText("The crash dump couldn't be added to this report.")).not.toBeNull();
  });

  test('a crash dump that made it into the report is not reported as missing', async () => {
    installBridge({ create: withBundled('extra/renderer.dmp') });
    await renderDialog({ crashInvite: BOOT_INVITE });
    await userEvent.click(checkbox('Crash dump'));
    await createReport();

    expect(screen.queryByText("The crash dump couldn't be added to this report.")).toBeNull();
  });

  test('an unticked crash dump is not reported as missing from the review', async () => {
    installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });
    await createReport();

    expect(screen.queryByText("The crash dump couldn't be added to this report.")).toBeNull();
  });

  test('a crash invite with no available minidump shows no dump row and sends no flag', async () => {
    const log = installBridge();
    await renderDialog({
      crashInvite: {
        eventId: 'boot:1751871600001',
        kind: 'boot',
        context: { dirtyShutdown: true, newMinidumps: 0 },
        minidumpAvailable: false,
      },
    });

    expect(screen.queryByRole('checkbox', { name: 'Crash dump' })).toBeNull();
    expect(screen.getByText('OpenKnowledge quit unexpectedly last time.')).not.toBeNull();

    await createReport();

    expect(log.createCalls[0]).not.toHaveProperty('includeCrashDump');
    expect(log.createCalls[0]).not.toHaveProperty('crashEventId');
  });

  test('the review step says so when the dump that prompted the report could not be added, and the report still sends', async () => {
    const log = installBridge();
    await renderDialog({
      crashInvite: {
        eventId: 'boot:dump:1751871600002',
        kind: 'boot',
        context: { dirtyShutdown: false, newMinidumps: 1 },
        minidumpAvailable: false,
      },
    });

    expect(screen.queryByRole('checkbox', { name: 'Crash dump' })).toBeNull();
    await createReport();

    expect(screen.getByText("The crash dump couldn't be added to this report.")).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(log.sendCalls.map((call) => call.zipPath)).toEqual([ZIP_PATH]);
  });

  test('a dump that prompted the report and made it into the report is not reported as missing', async () => {
    installBridge({ create: withBundled('extra/renderer.dmp') });
    await renderDialog({
      crashInvite: {
        eventId: 'boot:dump:1751871600003',
        kind: 'boot',
        context: { dirtyShutdown: false, newMinidumps: 1 },
        minidumpAvailable: true,
      },
    });
    await userEvent.click(checkbox('Crash dump'));
    await createReport();

    expect(screen.getByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(screen.queryByText("The crash dump couldn't be added to this report.")).toBeNull();
  });

  test('a session that left no dump of its own is not reported as missing one', async () => {
    installBridge();
    await renderDialog({
      crashInvite: {
        eventId: 'boot:1751871600001',
        kind: 'boot',
        context: { dirtyShutdown: true, newMinidumps: 0 },
        minidumpAvailable: false,
      },
    });
    await createReport();

    expect(screen.getByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(screen.queryByText("The crash dump couldn't be added to this report.")).toBeNull();
  });

  test('a crash invite that names the crashed version folds it in last', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: { ...BOOT_INVITE, crashedAppVersion: '0.41.0' } });

    await createReport();

    expect(log.createCalls).toEqual([
      {
        level: 'standard',
        note: 'Crash source: previous session ended without a clean quit\nCrash event: boot:1751871600000\nCrashed app version: 0.41.0',
        includeCrashDump: false,
      },
    ]);
  });

  test('a crash invite with no crashed version composes the note without that line', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    await createReport();

    expect(log.createCalls[0]?.note).not.toContain('Crashed app version');
  });

  test('a crash invite that names when it crashed folds the time and its age in', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: { ...BOOT_INVITE, crashedAt: '2026-08-31T03:15:17.929Z' } });

    await createReport();

    const note = log.createCalls[0]?.note ?? '';
    expect(note).toContain('Crashed at: 2026-08-31T03:15:17.929Z (');
    expect(note).toMatch(/Crashed at: .+ \(\d+[smhd] ago\)/);
  });

  test('a crash invite with no crash time composes the note without that line', async () => {
    const log = installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    await createReport();

    expect(log.createCalls[0]?.note).not.toContain('Crashed at');
  });

  test('a plain compose with no dump on hand renders no crash-dump opt-in and sends no flag', async () => {
    const log = installBridge();
    await renderDialog();

    expect(screen.queryByRole('checkbox', { name: 'Crash dump' })).toBeNull();

    await createReport();
    expect(log.createCalls).toEqual([{ level: 'standard' }]);
  });

  test('a manually-opened report includes the dump main is holding once ticked, with no crash event', async () => {
    const log = installBridge({
      crashDumpAvailability: () => Promise.resolve({ available: true }),
    });
    await renderDialog();

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Crash dump' }));
    await createReport();

    expect(log.createCalls[0]?.includeCrashDump).toBe(true);
    expect(log.createCalls[0]).not.toHaveProperty('crashEventId');
  });

  test('a manually-opened report offers nothing when main holds no dump', async () => {
    const log = installBridge({
      crashDumpAvailability: () => Promise.resolve({ available: false }),
    });
    await renderDialog();
    await vi.waitFor(() => expect(log.crashDumpAvailabilityCalls).toBe(1));

    expect(screen.queryByRole('checkbox', { name: 'Crash dump' })).toBeNull();

    await createReport();
    expect(log.createCalls[0]).not.toHaveProperty('includeCrashDump');
  });

  test('a crash invite reads availability off its own event, not the probe', async () => {
    const log = installBridge({
      crashDumpAvailability: () => Promise.resolve({ available: false }),
    });
    await renderDialog({ crashInvite: BOOT_INVITE });

    expect(checkbox('Crash dump')).not.toBeNull();
    expect(log.crashDumpAvailabilityCalls).toBe(0);
  });

  test('the review card qualifies the redaction claim when a raw crash dump is bundled', async () => {
    installBridge({
      create: () =>
        Promise.resolve({
          ...CREATE_OK,
          summary: {
            ...SUMMARY,
            level: 'full',
            files: [...SUMMARY.files, 'extra/renderer-crash.dmp'],
          },
        }),
    });
    await renderDialog({ crashInvite: BOOT_INVITE });

    await createReport();

    expect(
      screen.getByText(/6\.8 MB · secrets redacted · 3 files · crash dump not redacted/),
    ).not.toBeNull();
  });

  test('the review card keeps the unqualified redaction claim when no crash dump is bundled', async () => {
    installBridge();
    await renderDialog();
    await createReport();

    expect(screen.getByText(/6\.8 MB · secrets redacted · 2 files/)).not.toBeNull();
    expect(screen.queryByText(/crash dump not redacted/)).toBeNull();
  });

  test('a captured screenshot is attached beside the note with its size and a full-size preview', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });

    const shot = screen.getByRole('button', { name: 'Enlarge automatic screenshot' });
    expect(screen.getByText('Automatic screenshot')).not.toBeNull();
    expect(
      screen.getByText(`${atob(SCREENSHOT.dataUrl.split(',')[1] ?? '').length} B`),
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Remove automatic screenshot' })).not.toBeNull();

    await userEvent.click(shot);
    const preview = await screen.findByRole('dialog', { name: 'Screenshot preview' });
    expect(
      within(preview).getByRole('img', { name: 'Preview of the screenshot' }).getAttribute('src'),
    ).toBe(SCREENSHOT.dataUrl);
  });

  test('pressing inside an attachment preview keeps the browser default and leaves focus alone', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });

    await userEvent.click(screen.getByRole('button', { name: 'Enlarge automatic screenshot' }));
    const preview = await screen.findByRole('dialog', { name: 'Screenshot preview' });
    const image = within(preview).getByRole('img', { name: 'Preview of the screenshot' });
    const focused = document.activeElement;
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    image.dispatchEvent(press);

    expect(press.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(focused);
  });

  test('pressing empty space below the note moves focus into the note', async () => {
    installBridge();
    await renderDialog();
    const addon = noteBox()
      .closest('[data-slot="input-group"]')
      ?.querySelector<HTMLElement>('[data-slot="input-group-addon"] > div');
    if (!addon) throw new Error('Missing the attachment row below the note.');
    noteBox().blur();
    expect(document.activeElement).not.toBe(noteBox());
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    addon.dispatchEvent(press);

    expect(press.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(noteBox());
  });

  test('an image pasted into the note attaches and is announced', async () => {
    installBridge();
    await renderDialog();

    const event = pasteImage(noteBox());

    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByText('image.png')).not.toBeNull();
    expect(screen.getByText('1 image attached')).not.toBeNull();
  });

  test('an image pasted while the screenshot preview is open does not attach behind it', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });
    await userEvent.click(screen.getByRole('button', { name: 'Enlarge automatic screenshot' }));
    const preview = await screen.findByRole('dialog', { name: 'Screenshot preview' });

    const event = pasteImage(preview);

    expect(event.defaultPrevented).toBe(false);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('image.png')).toBeNull();
  });

  test('an image pasted on the review step is not attached behind it', async () => {
    installBridge();
    await renderDialog();
    await createReport();

    const event = pasteImage(screen.getByRole('dialog'));

    expect(event.defaultPrevented).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByText('image.png')).toBeNull();
  });

  test('with no screenshot captured the dialog offers none and sends no screenshot flag', async () => {
    const log = installBridge();
    await renderDialog({ capture: BUG_REPORT_NO_CAPTURE });

    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Enlarge automatic screenshot' })).toBeNull();
    await createReport();

    expect(log.createCalls).toEqual([{ level: 'standard' }]);
  });

  test('the review card leaves the redaction claim unqualified for a screenshot-only bundle', async () => {
    installBridge({ create: withBundled('extra/screenshot.png') });
    await renderDialog({ capture: WITH_SCREENSHOT });

    await createReport();

    expect(screen.getByText(/6\.8 MB · secrets redacted · 3 files/)).not.toBeNull();
    expect(screen.queryByText(/crash dump not redacted/)).toBeNull();
  });

  test('a screenshot-bearing bundle tells main to upload the screenshot', async () => {
    const log = installBridge({ create: withBundled('extra/screenshot.png') });
    await renderDialog({ capture: WITH_SCREENSHOT });

    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await vi.waitFor(() => {
      expect(log.sendCalls).toHaveLength(1);
    });
    expect(log.sendCalls[0]?.includeScreenshot).toBe(true);
  });

  test('the screenshot hint says the pointer is marked only when one was drawn', async () => {
    installBridge();
    await renderDialog({ capture: { screenshot: SCREENSHOT, pointerMarked: true } });

    expect(screen.getByText("The pointer's position is marked.")).not.toBeNull();
  });

  test('with no marker drawn, the screenshot hint does not mention one', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });

    expect(screen.getByRole('button', { name: 'Enlarge automatic screenshot' })).not.toBeNull();
    expect(screen.queryByText(/pointer's position is marked/)).toBeNull();
  });

  test('the crash-invite variant opens with no screenshot', async () => {
    installBridge();
    await renderDialog({ crashInvite: BOOT_INVITE });

    expect(screen.queryByRole('button', { name: 'Enlarge automatic screenshot' })).toBeNull();
    expect(screen.getByText('OpenKnowledge quit unexpectedly last time.')).not.toBeNull();
  });

  test('enlarging the screenshot keeps the note and the screenshot and returns focus to the trigger', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });
    await userEvent.type(noteBox(), 'Keep this draft');
    const trigger = screen.getByRole('button', { name: 'Enlarge automatic screenshot' });

    await userEvent.click(trigger);
    expect(screen.getByRole('heading', { name: 'Screenshot preview' })).not.toBeNull();
    await userEvent.keyboard('{Escape}');

    await vi.waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Screenshot preview' })).toBeNull(),
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.getByRole('button', { name: 'Remove automatic screenshot' })).not.toBeNull();
    expect(noteBox().value).toBe('Keep this draft');
  });

  test('a pasted image becomes a tile with its size, a full-size preview and a remove control', async () => {
    const log = installBridge();
    await renderDialog();

    pasteImage(noteBox());
    expect(await screen.findByText('image.png')).not.toBeNull();
    expect(screen.getByText('3 B')).not.toBeNull();

    const trigger = screen.getByRole('button', { name: 'Enlarge image.png' });
    await userEvent.click(trigger);
    const preview = await screen.findByRole('dialog', { name: 'image.png' });
    expect(
      within(preview).getByText('Not redacted. Check the image before sharing.'),
    ).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'image.png' })).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

    await userEvent.click(screen.getByRole('button', { name: 'Remove image.png' }));
    expect(screen.queryByText('image.png')).toBeNull();
    await createReport();
    expect(log.createCalls).toEqual([{ level: 'standard' }]);
  });

  test('the Attach images tile opens the file picker, and picked images ride the report beside the screenshot', async () => {
    const log = installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });
    const input = screen.getByRole('dialog').querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error('missing file input');
    const openPicker = vi.spyOn(input, 'click').mockImplementation(() => {});

    await userEvent.click(screen.getByRole('button', { name: 'Attach images' }));
    expect(openPicker).toHaveBeenCalledOnce();
    openPicker.mockRestore();
    await userEvent.upload(input, new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' }));

    expect(await screen.findByText('photo.jpg')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Enlarge automatic screenshot' })).not.toBeNull();
    await createReport();
    expect(log.createCalls[0]?.attachments?.map((file) => file.contentType)).toEqual([
      'image/jpeg',
    ]);
  });

  test('removing an image tile moves focus to the next tile, and the last removal to Attach images', async () => {
    installBridge();
    await renderDialog();
    const clipboardData = new DataTransfer();
    for (const name of ['one.png', 'two.png'])
      clipboardData.items.add(new File([name], name, { type: 'image/png' }));
    act(() => {
      noteBox().dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    });
    await screen.findByText('two.png');

    await userEvent.click(screen.getByRole('button', { name: 'Remove one.png' }));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove two.png' })),
    );
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Attach images' })),
    );
  });

  test('removing the screenshot tile hands focus to the image tile beside it', async () => {
    installBridge();
    await renderDialog({ capture: WITH_SCREENSHOT });
    pasteImage(noteBox());
    await screen.findByText('image.png');

    await userEvent.click(screen.getByRole('button', { name: 'Remove automatic screenshot' }));

    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove image.png' })),
    );
  });

  test('images dropped on the Attach images tile attach', async () => {
    const log = installBridge();
    await renderDialog();
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['png'], 'dropped.png', { type: 'image/png' }));
    const tile = screen.getByRole('button', { name: 'Attach images' });

    act(() => {
      tile.dispatchEvent(
        new DragEvent('dragover', { dataTransfer, bubbles: true, cancelable: true }),
      );
      tile.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });

    expect(await screen.findByText('dropped.png')).not.toBeNull();
    await createReport();
    expect(log.createCalls[0]?.attachments).toHaveLength(1);
  });

  test('the Attach images tile turns off once the image limit is reached', async () => {
    installBridge();
    await renderDialog();
    const clipboardData = new DataTransfer();
    for (const name of ['one.png', 'two.png', 'three.png'])
      clipboardData.items.add(new File([name], name, { type: 'image/png' }));

    act(() => {
      noteBox().dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    });

    expect(await screen.findByText('three.png')).not.toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Attach images' }).disabled).toBe(
      true,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove two.png' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Attach images' }).disabled).toBe(
      false,
    );
  });
});

describe('ReportBugDialog review before sending', () => {
  test('a desktop report is always reviewed before it is sent, even with a skip preference saved by an older build', async () => {
    const savedSkipPreference = 'ok-bug-report-skip-zip-review-v1';
    localStorage.setItem(savedSkipPreference, 'true');
    onTestFinished(() => localStorage.removeItem(savedSkipPreference));
    const log = installBridge();
    await renderDialog();

    expect(checkbox(SHARE_EMAIL)).not.toBeNull();
    expect(screen.queryByRole('checkbox', { name: /without reviewing/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));

    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(log.createCalls).toHaveLength(1);
    expect(log.sendCalls).toHaveLength(0);
  });
});

describe('ReportBugDialog contact email opt-in', () => {
  function emailInput() {
    return screen.getByRole<HTMLInputElement>('textbox', { name: 'Email for followups' });
  }

  test('the input stays hidden until the box is ticked', async () => {
    installBridge();
    await renderDialog();

    expect(screen.queryByRole('textbox', { name: 'Email for followups' })).toBeNull();
    await userEvent.click(checkbox(SHARE_EMAIL));
    expect(emailInput().getAttribute('placeholder')).toBe('you@company.com');
  });

  test('an unticked box never blocks Create and sends no email on the wire', async () => {
    const log = installBridge();
    await renderDialog();

    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(log.sendCalls).toHaveLength(1);
    expect(log.sendCalls[0]?.metadata.email).toBeUndefined();
  });

  test('a ticked box with an invalid address blocks Create with the shared message', async () => {
    const log = installBridge();
    await renderDialog();

    await userEvent.click(checkbox(SHARE_EMAIL));
    await userEvent.type(emailInput(), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));

    expect(screen.getByText('Please enter a valid email.')).not.toBeNull();
    expect(log.createCalls).toHaveLength(0);
  });

  test('a valid address rides the send metadata and is remembered for next time', async () => {
    const log = installBridge();
    await renderDialog();

    await userEvent.click(checkbox(SHARE_EMAIL));
    await userEvent.type(emailInput(), 'me@example.com');
    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(log.sendCalls[0]?.metadata.email).toBe('me@example.com');
    expect(contactEmailStore.getSnapshot().email).toBe('me@example.com');
  });

  test('a remembered address leaves the box unticked and prefills the input once ticked', async () => {
    contactEmailStore.remember('stored@example.com');
    installBridge();
    await renderDialog();

    expect(checkbox(SHARE_EMAIL).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('textbox', { name: 'Email for followups' })).toBeNull();
    await userEvent.click(checkbox(SHARE_EMAIL));
    expect(emailInput().value).toBe('stored@example.com');
  });

  test('sending without ticking the box shares no email and keeps the remembered address', async () => {
    contactEmailStore.remember('stored@example.com');
    const log = installBridge();
    await renderDialog();

    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(log.sendCalls[0]?.metadata.email).toBeUndefined();
    expect(contactEmailStore.getSnapshot().email).toBe('stored@example.com');
  });
});

describe('ReportBugDialog signed-in account email', () => {
  const ACCOUNT_EMAIL = 'reader@example.test';
  const CLOUD_SERVER = parseCloudServer('https://app.openknowledge.com');
  if (CLOUD_SERVER === undefined) throw new Error('the fixture server was refused');
  const READER = {
    id: 'reader',
    name: 'Reader',
    email: ACCOUNT_EMAIL,
    image: null,
    imageSource: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    companyDomain: null,
    deactivatedAt: null,
  } as const;

  function signIn() {
    installShellClients();
    act(() => showSignedInAccount(READER));
  }

  function signInLikeADesktopWindow(answerProfile: () => Response) {
    installShellClients();
    routePublicApiRequests(window, async (_scope, input) =>
      new URL(input, location.origin).pathname === '/v1/me'
        ? answerProfile()
        : new Response(null, { status: 404 }),
    );
    act(() => {
      bindPageAccount(READER.id);
      queryClient.setQueryData(SIGNED_IN_SESSION_KEY, {
        status: 'signed-in',
        account: { server: CLOUD_SERVER, accountId: READER.id },
      });
    });
  }

  function signOut() {
    act(() => queryClient.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' }));
  }

  function accountEmailRow(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-consent-item="accountEmail"]');
  }

  afterEach(() => {
    queryClient.clear();
    endPageAccountChange();
    resetPageAccountForTests();
  });

  test('a signed-in window includes the account email and asks for no other', async () => {
    installBridge({ cloudServer: CLOUD_SERVER });
    signIn();
    await renderDialog();
    await openWhatsSent();

    const row = accountEmailRow();
    expect(row?.textContent).toContain('Your account email');
    expect(row?.textContent).toContain(`${ACCOUNT_EMAIL}, so we can follow up.`);
    expect(screen.queryByRole('checkbox', { name: SHARE_EMAIL })).toBeNull();
  });

  test('the account email rides the send metadata without being remembered as a typed one', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signIn();
    contactEmailStore.remember('typed@example.com');
    await renderDialog();

    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(log.sendCalls[0]?.metadata.email).toBe(ACCOUNT_EMAIL);
    expect(contactEmailStore.getSnapshot().email).toBe('typed@example.com');
  });

  test('signing out while the dialog is open brings back the opt-in and sends no email', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signIn();
    await renderDialog();
    await openWhatsSent();
    expect(accountEmailRow()).not.toBeNull();

    signOut();

    expect(accountEmailRow()).toBeNull();
    expect(checkbox(SHARE_EMAIL).getAttribute('aria-checked')).toBe('false');
    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(log.sendCalls[0]?.metadata.email).toBeUndefined();
  });

  test('a window that knows only who is signed in loads the account email when the dialog opens', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInLikeADesktopWindow(() => Response.json(READER));
    await renderDialog();
    await openWhatsSent();

    await vi.waitFor(() => expect(accountEmailRow()?.textContent).toContain(ACCOUNT_EMAIL));
    expect(screen.queryByRole('checkbox', { name: SHARE_EMAIL })).toBeNull();
    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(log.sendCalls[0]?.metadata.email).toBe(ACCOUNT_EMAIL);
  });

  test('when the account email cannot be loaded the dialog offers the opt-in and sends no email', async () => {
    let profileReads = 0;
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInLikeADesktopWindow(() => {
      profileReads += 1;
      return new Response(null, { status: 503 });
    });
    await renderDialog();
    await openWhatsSent();

    await vi.waitFor(() => expect(profileReads).toBeGreaterThan(0));
    expect(accountEmailRow()).toBeNull();
    expect(checkbox(SHARE_EMAIL).getAttribute('aria-checked')).toBe('false');
    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(log.sendCalls[0]?.metadata.email).toBeUndefined();
  });

  test('signing in while the dialog is open replaces the opt-in with the account email', async () => {
    installBridge({ cloudServer: CLOUD_SERVER });
    await renderDialog();
    expect(checkbox(SHARE_EMAIL)).not.toBeNull();
    await openWhatsSent();

    signIn();

    expect(screen.queryByRole('checkbox', { name: SHARE_EMAIL })).toBeNull();
    expect(accountEmailRow()?.textContent).toContain(ACCOUNT_EMAIL);
  });
});

describe('ReportBugDialog skipping review for inkeep.com accounts', () => {
  const SKIP_COMPOSE = 'Skip the review step and send right away';
  const SKIP_REVIEW = 'Skip this review step next time';
  const CLOUD_SERVER = parseCloudServer('https://app.openknowledge.com');
  if (CLOUD_SERVER === undefined) throw new Error('the fixture server was refused');

  function makeAccount(userId: string, email: string) {
    return {
      id: userId,
      name: 'Taylor',
      signInName: 'Taylor',
      signInMethod: 'google',
      customName: null,
      email,
      image: null,
      signInImage: null,
      pictureSource: 'sign_in',
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
    } as const;
  }

  function signInAs(userId: string, email: string) {
    installShellClients();
    act(() => showSignedInAccount(makeAccount(userId, email)));
  }

  function signOut() {
    act(() => queryClient.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' }));
  }

  afterEach(() => {
    localStorage.clear();
    queryClient.clear();
    endPageAccountChange();
    resetPageAccountForTests();
  });

  test('non-inkeep.com signed-in accounts never see the skip option even if an inkeep.com account enabled it', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog();
    await userEvent.click(checkbox(SKIP_COMPOSE));
    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('true');
    cleanup();
    queryClient.clear();
    endPageAccountChange();
    resetPageAccountForTests();

    signInAs('usr_external', 'taylor@example.com');
    await renderDialog();

    expect(screen.queryByRole('checkbox', { name: SKIP_COMPOSE })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(screen.queryByRole('checkbox', { name: SKIP_REVIEW })).toBeNull();
    expect(log.sendCalls).toHaveLength(0);
  });

  test('an inkeep.com account can enable skip-review on the compose screen, persist it across reopens, and uncheck it to review again', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'Taylor@Inkeep.COM');
    const { reopen } = await renderDialog();

    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('button', { name: 'Create report' })).not.toBeNull();

    await userEvent.click(checkbox(SKIP_COMPOSE));
    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await vi.waitFor(() => expect(log.sendCalls).toHaveLength(1));
    expect(log.createCalls).toHaveLength(1);
    expect(log.sendCalls[0]?.metadata.email).toBe('Taylor@Inkeep.COM');
    expect(screen.queryByRole('heading', { name: 'Review your report' })).toBeNull();

    reopen();
    await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: 'Send report' })).not.toBeNull();

    await userEvent.click(checkbox(SKIP_COMPOSE));
    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('false');
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(log.sendCalls).toHaveLength(1);
  });

  test('an inkeep.com account can opt in from the review step so future reports skip review', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    const { reopen } = await renderDialog();

    await createReport();
    expect(checkbox(SKIP_REVIEW).getAttribute('aria-checked')).toBe('false');

    await userEvent.click(checkbox(SKIP_REVIEW));
    expect(checkbox(SKIP_REVIEW).getAttribute('aria-checked')).toBe('true');
    expect(log.sendCalls).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => expect(log.sendCalls).toHaveLength(1));

    reopen();
    await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(checkbox(SKIP_COMPOSE).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => expect(log.sendCalls).toHaveLength(2));
    expect(screen.queryByRole('heading', { name: 'Review your report' })).toBeNull();
  });

  test('a crash invite updates its description and sends directly when skip-review is enabled', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog({ crashInvite: BOOT_INVITE });

    expect(
      screen.getByText('A report helps us find the cause. Nothing is sent until you review it.'),
    ).not.toBeNull();

    await userEvent.click(checkbox(SKIP_COMPOSE));
    expect(
      screen.getByText(
        'A report helps us find the cause. Nothing is sent until you choose Send report.',
      ),
    ).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await vi.waitFor(() => expect(log.sendCalls).toHaveLength(1));
    expect(screen.queryByRole('heading', { name: 'Review your report' })).toBeNull();
  });

  test('signing out while the dialog is open hides the skip option and restores review before sending', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog();

    await userEvent.click(checkbox(SKIP_COMPOSE));
    expect(screen.getByRole('button', { name: 'Send report' })).not.toBeNull();

    signOut();

    expect(screen.queryByRole('checkbox', { name: SKIP_COMPOSE })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(log.sendCalls).toHaveLength(0);
  });

  test('a failed bundle creation stays on the compose screen and does not send when skip-review is enabled', async () => {
    const log = installBridge({
      cloudServer: CLOUD_SERVER,
      create: () => Promise.resolve({ ok: false, error: 'disk full' }),
    });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog();

    await userEvent.click(checkbox(SKIP_COMPOSE));
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(await screen.findByRole('alert')).not.toBeNull();
    expect(screen.getByText('disk full')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Report a bug' })).not.toBeNull();
    expect(log.sendCalls).toHaveLength(0);
  });

  test('cloud web never renders the desktop skip-review option even for an inkeep.com account', async () => {
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog();

    expect(screen.queryByRole('checkbox', { name: SKIP_COMPOSE })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send report' })).not.toBeNull();
  });

  test('skip-review still falls back to review when a requested crash dump is missing from the bundle', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog({ crashInvite: BOOT_INVITE });

    await userEvent.click(checkbox(SKIP_COMPOSE));
    await userEvent.click(checkbox('Crash dump'));
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(screen.getByText("The crash dump couldn't be added to this report.")).not.toBeNull();
    expect(log.sendCalls).toHaveLength(0);
  });

  test('skip-review still falls back to review when a requested agent conversation is missing from the bundle', async () => {
    const log = installBridge({ cloudServer: CLOUD_SERVER });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog({
      agentChat: { threadId: 'thread-1', title: 'Table sync issue', agent: { id: 'claude-acp' } },
    });

    await userEvent.click(checkbox(SKIP_COMPOSE));
    await userEvent.click(checkbox(/This conversation/));
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(await screen.findByRole('heading', { name: 'Review your report' })).not.toBeNull();
    expect(screen.getByText("The conversation couldn't be added to this report.")).not.toBeNull();
    expect(log.sendCalls).toHaveLength(0);
  });

  test('skip-review sends directly when a requested crash dump is included in the bundle', async () => {
    const log = installBridge({
      cloudServer: CLOUD_SERVER,
      create: () =>
        Promise.resolve({
          ...CREATE_OK,
          summary: { ...CREATE_OK.summary, files: [...CREATE_OK.summary.files, 'extra/crash.dmp'] },
        }),
    });
    signInAs('usr_inkeep', 'taylor@inkeep.com');
    await renderDialog({ crashInvite: BOOT_INVITE });

    await userEvent.click(checkbox(SKIP_COMPOSE));
    await userEvent.click(checkbox('Crash dump'));
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await vi.waitFor(() => expect(log.sendCalls).toHaveLength(1));
    expect(screen.queryByRole('heading', { name: 'Review your report' })).toBeNull();
  });
});

describe('ReportBugDialog reporter attachments', () => {
  function pngFile(name: string, bytes = [0x89, 0x50, 0x4e, 0x47]) {
    return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
  }

  function fileInput(): HTMLInputElement {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error('no attachment file input rendered');
    return input;
  }

  test('the row explains that reporter images are sent unredacted', async () => {
    installBridge();
    await renderDialog();

    expect(
      screen.getByText('Screenshots and images are sent as they are, so check them first.'),
    ).not.toBeNull();
  });

  test('a picked image renders a removable card and rides the create request', async () => {
    const log = installBridge();
    await renderDialog();

    await userEvent.upload(fileInput(), pngFile('dialog.png'));
    expect(screen.getByText('dialog.png')).not.toBeNull();

    await createReport();

    expect(log.createCalls[0]?.attachments).toHaveLength(1);
    expect(log.createCalls[0]?.attachments?.[0]?.contentType).toBe('image/png');
    expect(Array.from(log.createCalls[0]?.attachments?.[0]?.bytes ?? [])).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
  });

  test('removing the card drops it from the create request', async () => {
    const log = installBridge();
    await renderDialog();

    await userEvent.upload(fileInput(), pngFile('dialog.png'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove dialog.png' }));
    expect(screen.queryByText('dialog.png')).toBeNull();

    await createReport();

    expect(log.createCalls[0]?.attachments).toBeUndefined();
  });

  test('an over-cap selection is rejected with a visible error and can be corrected', async () => {
    installBridge();
    await renderDialog();

    await userEvent.upload(fileInput(), [
      pngFile('a.png', [1]),
      pngFile('b.png', [2]),
      pngFile('c.png', [3]),
      pngFile('d.png', [4]),
    ]);

    expect(screen.queryByText('d.png')).toBeNull();
    expect(screen.getByText('You can attach up to 3 images.')).not.toBeNull();
    expect(screen.queryByText('a.png')).toBeNull();
    await userEvent.upload(fileInput(), pngFile('a.png'));
    expect(screen.getByText('a.png')).not.toBeNull();
  });

  test('removing an attachment clears a rejected addition and submits the remaining files', async () => {
    const log = installBridge();
    await renderDialog();
    await userEvent.upload(fileInput(), [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')]);
    await userEvent.upload(fileInput(), pngFile('d.png'));
    expect(screen.getByText('No images added.')).not.toBeNull();
    expect(screen.getByText('You can attach up to 3 images.')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    expect(screen.queryByText('You can attach up to 3 images.')).toBeNull();
    expect(screen.queryByText('No images added.')).toBeNull();
    await createReport();
    expect(log.createCalls[0]?.attachments).toHaveLength(2);
  });

  test('a rejected addition does not come back after Create and Back', async () => {
    installBridge();
    await renderDialog();
    await userEvent.upload(fileInput(), [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')]);
    await userEvent.upload(fileInput(), pngFile('d.png'));
    expect(screen.getByText('No images added.')).not.toBeNull();
    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByText('No images added.')).toBeNull();
  });

  test('a rejected addition stays visible when Create stops on an invalid email', async () => {
    const log = installBridge();
    await renderDialog();
    await userEvent.upload(fileInput(), [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')]);
    await userEvent.upload(fileInput(), pngFile('d.png'));
    await userEvent.click(checkbox(SHARE_EMAIL));
    await userEvent.type(screen.getByRole('textbox', { name: 'Email for followups' }), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    expect(screen.getByText('Please enter a valid email.')).not.toBeNull();
    expect(screen.getByText('No images added.')).not.toBeNull();
    expect(log.createCalls).toHaveLength(0);
  });

  test('a rejected addition stays visible when Create fails', async () => {
    installBridge({
      create: () => Promise.resolve({ ok: false, error: 'zip destination not writable' }),
    });
    await renderDialog();
    await userEvent.upload(fileInput(), [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')]);
    await userEvent.upload(fileInput(), pngFile('d.png'));
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    expect(await screen.findByText("Couldn't create the report")).not.toBeNull();
    expect(screen.getByText('No images added.')).not.toBeNull();
  });

  test('an image pasted while the report is being created is not attached', async () => {
    installBridge({ create: () => new Promise(() => {}) });
    await renderDialog();
    const note = noteBox();
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));

    const event = pasteImage(note);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();
  });

  test('a report with no attachments sends includeAttachments false', async () => {
    const log = installBridge();
    await renderDialog();

    await createReport();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    expect(log.sendCalls[0]?.includeAttachments).toBe(false);
  });
});
