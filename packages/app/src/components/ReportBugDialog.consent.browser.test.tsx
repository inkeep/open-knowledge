import {
  BUG_REPORT_ITEMS,
  type BugReportConsentItemId,
  type BugReportHost,
  type BugReportHostContext,
  bugReportItemsFor,
  CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY,
  type CloudReportMetadata,
  DOCUMENT_HISTORY_WINDOW_MS,
} from '@inkeep/openknowledge-core/bug-report-consent';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportCreateResult,
  OkBugReportScreenshot,
} from '@inkeep/openknowledge-core/logger-types';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, server } from 'vitest/browser';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { BaseToaster } from '@/components/ui/base-toast';
import { dismissWithPausedExit, shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import type { BugReportCapture } from '@/lib/bug-report-capture';
import { BUG_REPORT_NO_CAPTURE } from '@/lib/bug-report-capture';
import { cloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import { contactEmailStore } from '@/lib/contact-email-store';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { registerDetailedDiagnosticsProvider } from '@/lib/detailed-diagnostics-provider';
import type { LocalDiagnosticEntry } from '@/lib/local-diagnostics/diagnostic-entry';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { showReportableDocument } from '@/lib/reportable-document';
import { toast } from '@/lib/toast';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugDialog } from './ReportBugDialog';
import type { ReportBugAgentChat } from './ReportBugDialogBody';

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  width: 1,
  height: 1,
};
const WITH_SCREENSHOT: BugReportCapture = { screenshot: SCREENSHOT, pointerMarked: false };

const CREATE_OK: OkBugReportCreateResult = {
  ok: true,
  zipPath: '/tmp/synthetic/bugreport.zip',
  zipSizeBytes: 1024,
  summary: {
    level: 'standard',
    systemWide: false,
    projectSlug: 'synthetic-project',
    logSelection: 'matched',
    files: ['sysinfo.json'],
    redactions: [],
    redactedLineCount: 0,
    generatedAt: '2026-11-17T00:00:00.000Z',
  },
};

const CRASH_INVITE: OkBugReportCrashDetectedEvent = {
  kind: 'render-process-gone',
  eventId: 'crash-synthetic-1',
  minidumpAvailable: true,
  context: { reason: 'crashed', exitCode: 1 },
};

const CHAT: ReportBugAgentChat = {
  threadId: 'thread-synthetic',
  title: 'Synthetic chat about tables',
  agentName: 'Claude Agent',
};

type CreateRequest = Record<string, unknown>;

function setDesktop(value: unknown) {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function installDesktop(crashDumpAvailable = false): CreateRequest[] {
  const calls: CreateRequest[] = [];
  setDesktop({
    platform: 'darwin',
    bugReport: {
      create: async (request: CreateRequest) => {
        calls.push(request);
        return CREATE_OK;
      },
      send: async () => ({ ok: true as const, reference: 'OK-SYNTH' }),
      crashDumpAvailability: async () => ({ available: crashDumpAvailable }),
    },
    shell: { showItemInFolder: async () => {} },
  });
  return calls;
}

interface CloudPost {
  readonly metadata: CloudReportMetadata;
  readonly parts: readonly string[];
  readonly detailedDiagnostics: string | null;
}

const RECORDED: readonly LocalDiagnosticEntry[] = [
  { at: Date.UTC(2026, 10, 17, 9, 0, 0), kind: 'page', route: '/project' },
  {
    at: Date.UTC(2026, 10, 17, 9, 0, 5),
    kind: 'log',
    level: 'warn',
    message: 'synthetic sync stalled for doc-1a2b3c4d',
  },
];

function registerRecording(bytes = 2048): () => void {
  const now = Date.now();
  return registerDetailedDiagnosticsProvider({
    summary: async () => ({ entries: RECORDED.length, bytes, oldestAt: now - 5 * 60_000 }),
    preview: async () => RECORDED,
    export: async () =>
      new Blob(
        [
          JSON.stringify({
            format: 'openknowledge-local-diagnostics',
            version: 1,
            entries: RECORDED,
          }),
        ],
        { type: 'application/json' },
      ),
    clear: async () => {},
  });
}

let heldReply: PromiseWithResolvers<Response> | undefined;

function holdReportReply() {
  heldReply = Promise.withResolvers<Response>();
  return heldReply;
}

function installCloud(
  respond: (signal: AbortSignal | null | undefined) => Promise<Response> = async () =>
    Response.json({ reference: 'PRD-0000' }),
): CloudPost[] {
  const posts: CloudPost[] = [];
  const cloudServer = parseCloudServer('https://app.openknowledge.com');
  assert(cloudServer, 'the fixture server was refused');
  installClients(
    createWebClients({
      cloudServer,
      onSignedIn: () => {},
    }),
  );
  Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
    snapshot: () => ({
      route: '/project',
      events: [],
      console: [{ level: 'error', at: 1, message: 'synthetic failure' }],
    }),
    capture: async () => null,
  });
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) !== '/v1/diagnostics/report' || !(init?.body instanceof FormData))
      throw new Error(`unexpected request: ${String(input)}`);
    const body = init.body;
    const detailed = body.get('detailedDiagnostics');
    posts.push({
      metadata: JSON.parse(String(body.get('report'))) as CloudReportMetadata,
      parts: [...new Set(body.keys())].sort(),
      detailedDiagnostics: detailed instanceof File ? await detailed.text() : null,
    });
    return respond(init.signal);
  });
  return posts;
}

async function openReopenableDialog(capture: BugReportCapture = BUG_REPORT_NO_CAPTURE) {
  let setOpen: ((open: boolean) => void) | null = null;
  function Host() {
    const [open, setHostOpen] = useState(true);
    useEffect(() => {
      setOpen = setHostOpen;
    }, []);
    return (
      <TooltipProvider>
        <ReportBugDialog capture={open ? capture : null} onClose={() => setHostOpen(false)} />
      </TooltipProvider>
    );
  }
  renderWithI18n(<Host />);
  await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
  return {
    reopen: async () => {
      act(() => setOpen?.(true));
      await screen.findByRole('dialog', { name: 'Report a bug' });
    },
  };
}

function imageFile(name: string, bytes: number): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
}

async function openDialog(
  props: {
    capture?: BugReportCapture;
    crashInvite?: OkBugReportCrashDetectedEvent;
    agentChat?: ReportBugAgentChat;
  } = {},
) {
  const { capture = BUG_REPORT_NO_CAPTURE, ...rest } = props;
  renderWithI18n(
    <TooltipProvider>
      <ReportBugDialog capture={capture} onClose={() => {}} {...rest} />
    </TooltipProvider>,
  );
  return screen.findByRole('dialog', {}, { timeout: 15_000 });
}

function describedText(element: Element): string {
  return (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

async function offeredItems(dialog: HTMLElement) {
  let sentWithEvery = screen.queryByRole('dialog', { name: 'Sent with every report' });
  if (sentWithEvery === null) {
    await userEvent.click(within(dialog).getByRole('button', { name: "What's sent" }));
    sentWithEvery = await screen.findByRole('dialog', { name: 'Sent with every report' });
  }
  const marked = (root: HTMLElement) => [
    ...root.querySelectorAll<HTMLElement>('[data-consent-item]'),
  ];
  const inDialog = marked(dialog);
  return [
    ...inDialog.filter((element) => element.dataset.consentItem === 'screenshot'),
    ...marked(sentWithEvery),
    ...inDialog.filter((element) => element.dataset.consentItem !== 'screenshot'),
  ].map((element) => ({
    id: element.dataset.consentItem,
    text: element.textContent ?? '',
  }));
}

function toggle(id: BugReportConsentItemId): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-consent-item="${id}"]`);
  if (row === null) throw new Error(`${id} is not offered`);
  return within(row).getByRole('checkbox');
}

function expectedItems(host: BugReportHost, context: Partial<BugReportHostContext>) {
  return bugReportItemsFor(host, {
    screenshotCaptured: false,
    screenCaptureSupported: false,
    crashDumpFound: false,
    openedFromChat: false,
    documentOpen: false,
    detailedDiagnosticsProvider: false,
    signedIn: false,
    ...context,
  }).filter((id) => BUG_REPORT_ITEMS[id].control !== 'action');
}

let stopCloudSendToasts: () => void = () => {};

function openCloudSendToasts() {
  renderWithI18n(<BaseToaster />);
  stopCloudSendToasts = installCloudBugReportSendToasts();
}

async function toastTitled(title: string) {
  await expect.element(page.getByRole('dialog', { name: title, exact: true })).toBeVisible();
  const found = shownNotices().find((shown) => shown.title === title);
  assert(found, `no active notice titled ${title}`);
  return found;
}

const displayMedia = Object.getOwnPropertyDescriptor(MediaDevices.prototype, 'getDisplayMedia');

beforeEach(() => {
  Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', {
    configurable: true,
    value: undefined,
  });
});

afterEach(async () => {
  try {
    heldReply?.resolve(Response.json({ reference: 'PRD-0000' }));
    heldReply = undefined;
    await vi.waitFor(
      () =>
        expect(
          cloudBugReportSendManager.getSnapshot().filter((op) => op.status === 'sending'),
        ).toEqual([]),
      { timeout: server.config.hookTimeout / 2 },
    );
    for (const operation of cloudBugReportSendManager.getSnapshot())
      cloudBugReportSendManager.discard(operation.operationId);
  } finally {
    stopCloudSendToasts();
    toast.clearAll();
    stopCloudSendToasts = () => {};
    if (displayMedia !== undefined)
      Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', displayMedia);
    cleanup();
    vi.restoreAllMocks();
    setDesktop(undefined);
    Reflect.deleteProperty(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
  }
});

describe('bug report consent on the desktop transport', () => {
  test('offers the model items with the model copy, every Detailed item unticked', async () => {
    installDesktop(true);
    const dialog = await openDialog({ capture: WITH_SCREENSHOT, agentChat: CHAT });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-consent-item="crashDump"]')).not.toBeNull(),
    );
    const offered = await offeredItems(dialog);
    expect(offered.map((item) => item.id)).toEqual(
      expectedItems('desktop', {
        screenshotCaptured: true,
        crashDumpFound: true,
        openedFromChat: true,
      }),
    );
    for (const { id, text } of offered) {
      const item = BUG_REPORT_ITEMS[id as keyof typeof BUG_REPORT_ITEMS];
      if (id !== 'agentConversation' && id !== 'screenshot')
        expect(text).toContain(item.copy.label);
      if (item.tier === 'base' && id !== 'screenshot')
        expect(text).toContain(item.copy.description);
    }
    for (const id of [
      'detailedDiagnostics',
      'agentConversation',
      'crashDump',
      'contactEmail',
    ] as const)
      expect({ id, checked: toggle(id).getAttribute('aria-checked') }).toEqual({
        id,
        checked: 'false',
      });
  });

  test('after a crash the crash items say Recommended but stay unticked', async () => {
    installDesktop();
    await openDialog({ crashInvite: CRASH_INVITE });
    for (const id of ['detailedDiagnostics', 'crashDump'] as const) {
      const row = document.querySelector<HTMLElement>(`[data-consent-item="${id}"]`);
      expect(row?.textContent).toContain('Recommended');
      expect(toggle(id).getAttribute('aria-checked')).toBe('false');
    }
  });

  test('after a crash a screen reader hears Recommended with each crash item', async () => {
    installDesktop();
    await openDialog({ crashInvite: CRASH_INVITE });
    for (const name of ['Detailed diagnostics', 'Crash dump'])
      expect(screen.getByRole('checkbox', { name, description: /Recommended/ })).not.toBeNull();
  });

  test('an email remembered while the dialog is open keeps the ticks and the typed email', async () => {
    installDesktop();
    await openDialog();
    await userEvent.click(toggle('detailedDiagnostics'));
    await userEvent.click(toggle('contactEmail'));
    await userEvent.type(screen.getByRole('textbox', { name: 'Email for followups' }), 'me@x.co');

    try {
      act(() => contactEmailStore.remember('later@example.com'));
      expect(toggle('detailedDiagnostics').getAttribute('aria-checked')).toBe('true');
      expect(toggle('contactEmail').getAttribute('aria-checked')).toBe('true');
      expect(
        (screen.getByRole('textbox', { name: 'Email for followups' }) as HTMLInputElement).value,
      ).toBe('me@x.co');
    } finally {
      contactEmailStore.forget();
    }
  });

  test('an untouched report asks for the standard level with no Detailed item', async () => {
    const calls = installDesktop(true);
    await openDialog({ capture: WITH_SCREENSHOT, agentChat: CHAT });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-consent-item="crashDump"]')).not.toBeNull(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    expect(calls).toEqual([
      { level: 'standard', note: undefined, includeCrashDump: false, includeScreenshot: true },
    ]);
  });

  test('the payload carries exactly the ticked items, and the screenshot can be removed', async () => {
    const calls = installDesktop(true);
    await openDialog({ capture: WITH_SCREENSHOT, agentChat: CHAT });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-consent-item="crashDump"]')).not.toBeNull(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove automatic screenshot' }));
    expect(screen.queryByRole('button', { name: 'Enlarge automatic screenshot' })).toBeNull();
    await userEvent.click(toggle('detailedDiagnostics'));
    await userEvent.click(toggle('agentConversation'));
    expect(screen.getByText(/It may contain document content/)).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    expect(calls).toEqual([
      {
        level: 'full',
        note: undefined,
        includeCrashDump: false,
        includeScreenshot: false,
        agentChatThreadId: 'thread-synthetic',
      },
    ]);
  });

  test("the window's recording rides a report only when detailed diagnostics is ticked", async () => {
    const calls = installDesktop();
    const unregister = registerRecording();
    try {
      await openDialog();
      await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
      await screen.findByRole('heading', { name: 'Review your report' });
      cleanup();
      await openDialog();
      await userEvent.click(toggle('detailedDiagnostics'));
      await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
      await screen.findByRole('heading', { name: 'Review your report' });
      expect(
        screen.getByText("The app's recording for this brain couldn't be added to this report."),
      ).not.toBeNull();
    } finally {
      act(() => unregister());
    }
    expect(calls[0]).toEqual(expect.objectContaining({ level: 'standard' }));
    expect(calls[0]).not.toHaveProperty('localDiagnostics');
    expect(calls[1]).toEqual(expect.objectContaining({ level: 'full' }));
    const attached = calls[1]?.localDiagnostics;
    assert(attached instanceof Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(attached)).entries).toEqual(RECORDED);
  });

  test('the conversation row shows the chat title and stays quiet until ticked', async () => {
    installDesktop();
    await openDialog({ agentChat: CHAT });
    const box = screen.getByRole('checkbox', { name: 'This conversation' });
    expect(describedText(box)).toContain(
      'Your conversation with Claude Agent called Synthetic chat about tables.',
    );
    const names = document.querySelectorAll(
      '[data-consent-item="agentConversation"] [data-slot="entity-name"]',
    );
    expect([...names].map((name) => name.textContent)).toEqual([
      'Claude Agent',
      'Synthetic chat about tables',
    ]);
    expect(box.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/It may contain document content/)).toBeNull();
  });

  test("the desktop What's included popover describes the window's recording only when one exists", async () => {
    installDesktop();
    await openDialog();
    await userEvent.click(screen.getByRole('button', { name: "What's included" }));
    const withoutRecording = await screen.findByRole('dialog', { name: "What's included" });
    expect(within(withoutRecording).getByText('Logs')).not.toBeNull();
    expect(within(withoutRecording).queryByText('Never recorded')).toBeNull();
    cleanup();

    const unregister = registerRecording();
    try {
      await openDialog();
      await userEvent.click(screen.getByRole('button', { name: "What's included" }));
      const withRecording = await screen.findByRole('dialog', { name: "What's included" });
      expect(within(withRecording).getByText('Recorded')).not.toBeNull();
      expect(
        within(withRecording).getByText('What you type, copy or paste, and your Ask AI messages.'),
      ).not.toBeNull();
      expect(within(withRecording).getByText('Can still appear')).not.toBeNull();
    } finally {
      unregister();
    }
  });
});

describe('bug report consent on the Cloud transport', () => {
  test('offers the cloud-web items with the model copy, Detailed items unticked', async () => {
    installCloud();
    bindPageAccount('account-synthetic');
    const release = showReportableDocument({
      brainId: 'brain-synthetic',
      documentId: 'doc-synthetic',
    });
    try {
      const dialog = await openDialog({ capture: WITH_SCREENSHOT });
      expect((await offeredItems(dialog)).map((item) => item.id)).toEqual(
        expectedItems('cloud-web', {
          screenshotCaptured: true,
          documentOpen: true,
          signedIn: true,
        }),
      );
      expect(toggle('documentHistory').getAttribute('aria-checked')).toBe('false');
    } finally {
      act(() => release());
      resetPageAccountForTests();
    }
  });

  test('an untouched report posts the base report only, with every Detailed flag off', async () => {
    const posts = installCloud();
    const release = showReportableDocument({
      brainId: 'brain-synthetic',
      documentId: 'doc-synthetic',
    });
    try {
      await openDialog({ capture: WITH_SCREENSHOT });
      await userEvent.type(
        screen.getByRole('textbox', { name: /what happened/i }),
        'Synthetic note',
      );
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
    } finally {
      act(() => release());
    }
    expect(posts[0]).toEqual({
      metadata: {
        note: 'Synthetic note',
        route: '/project',
        events: [],
        consent: {
          screenshot: true,
          detailedDiagnostics: false,
          documentHistory: false,
          agentConversation: false,
          crashDump: false,
          screenRecording: false,
          contactEmail: false,
        },
      },
      parts: ['console', 'report', 'screenshot'],
      detailedDiagnostics: null,
    });
  });

  test('a signed-out reporter shares a typed email only after ticking it', async () => {
    const posts = installCloud();
    await openDialog();
    expect(toggle('contactEmail').getAttribute('aria-checked')).toBe('false');
    await userEvent.click(toggle('contactEmail'));
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Email for followups' }),
      'person@example.test',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.metadata.consent.contactEmail).toBe(true);
    expect(posts[0]?.metadata.email).toBe('person@example.test');
  });

  test('ticked items ride the post and a removed screenshot does not', async () => {
    const posts = installCloud();
    bindPageAccount('account-synthetic');
    const release = showReportableDocument({
      brainId: 'brain-synthetic',
      documentId: 'doc-synthetic',
    });
    try {
      await openDialog({ capture: WITH_SCREENSHOT });
      await userEvent.click(screen.getByRole('button', { name: 'Remove automatic screenshot' }));
      await userEvent.click(toggle('documentHistory'));
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
    } finally {
      act(() => release());
      resetPageAccountForTests();
    }
    const [post] = posts;
    expect(post?.parts).toEqual(['console', 'report']);
    expect(post?.metadata.consent).toEqual({
      screenshot: false,
      detailedDiagnostics: false,
      documentHistory: true,
      agentConversation: false,
      crashDump: false,
      screenRecording: false,
      contactEmail: false,
    });
    expect(post?.metadata.email).toBeUndefined();
    const history = post?.metadata.documentHistory;
    expect(history?.brainId).toBe('brain-synthetic');
    expect(history?.documentId).toBe('doc-synthetic');
    expect((history?.until ?? 0) - (history?.since ?? 0)).toBe(DOCUMENT_HISTORY_WINDOW_MS);
  });

  test('document history is offered only to a signed-in reporter with a document open', async () => {
    installCloud();
    const release = showReportableDocument({ brainId: 'brain-synthetic', documentId: 'doc-a' });
    try {
      const dialog = await openDialog();
      expect((await offeredItems(dialog)).map((item) => item.id)).not.toContain('documentHistory');
    } finally {
      act(() => release());
    }
    cleanup();
    bindPageAccount('account-synthetic');
    try {
      const dialog = await openDialog();
      expect((await offeredItems(dialog)).map((item) => item.id)).not.toContain('documentHistory');
    } finally {
      resetPageAccountForTests();
    }
  });

  test('a signed-in page lists the account email as included and offers no other email', async () => {
    const posts = installCloud();
    bindPageAccount('account-synthetic');
    try {
      const dialog = await openDialog();
      const offered = (await offeredItems(dialog)).map((item) => item.id);
      expect(offered).toContain('accountEmail');
      expect(offered).not.toContain('contactEmail');
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
    } finally {
      resetPageAccountForTests();
    }
    expect(posts[0]?.metadata.email).toBeUndefined();
    expect(posts[0]?.metadata.consent.contactEmail).toBe(false);
  });

  test.each([
    [429, 'Reporting is busy. Please try again in a minute.'],
    [502, 'The report could not be confirmed.'],
  ])(
    'a %i closes the dialog and a failure toast offers a retry and a download',
    async (status, copy) => {
      let answer = status;
      const posts = installCloud(async () =>
        answer === 200
          ? Response.json({ reference: 'PRD-0000' })
          : Response.json({ code: 'synthetic' }, { status: answer }),
      );
      openCloudSendToasts();
      await openReopenableDialog(WITH_SCREENSHOT);
      await userEvent.type(screen.getByRole('textbox', { name: /what happened/i }), 'Keep me');
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

      await expect
        .element(page.getByRole('dialog', { name: 'Report a bug' }))
        .not.toBeInTheDocument();
      const failure = await toastTitled("Couldn't send the report");
      expect(failure.description).toContain(copy);
      expect(failure.description).toContain(
        'Your report is kept on this page until you reload it or close this message.',
      );
      expect(failure.description).not.toContain('preserved');
      expect(failure.description).toContain(
        "It doesn't contain the screenshot, your images or the screen recording",
      );
      expect(failure.description).not.toContain('detailed diagnostics');
      answer = 200;
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect((await toastTitled('Thanks for the report!')).description).toContain('PRD-0000');
      expect(posts).toHaveLength(2);
      expect(posts[1]?.metadata.note).toBe('Keep me');
      expect(posts[1]?.parts).toContain('screenshot');
    },
  );

  test('a retry that fails at once keeps the report for the next retry and the download', async () => {
    const answers = [502, 429, 200];
    const posts = installCloud(async () => {
      const status = answers.shift() ?? 200;
      return status === 200
        ? Response.json({ reference: 'PRD-0000' })
        : Response.json({ code: 'synthetic' }, { status });
    });
    openCloudSendToasts();
    await openReopenableDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    const failure = page.getByRole('dialog', { name: "Couldn't send the report" });
    await expect.element(failure).toBeVisible();
    const firstFailure = failure.element();
    assert(firstFailure instanceof HTMLElement);
    await expect
      .element(page.getByRole('dialog', { name: 'Report a bug' }))
      .not.toBeInTheDocument();

    await failure.getByRole('button', { name: 'Try again' }).click();
    await expect
      .element(failure)
      .toMatchTextContent(/Reporting is busy\. Please try again in a minute\./);
    expect(failure.element()).toBe(firstFailure);
    expect(posts).toHaveLength(2);
    expect(
      cloudBugReportSendManager
        .getSnapshot()
        .map((operation) => cloudBugReportSendManager.file(operation.operationId)),
    ).toEqual([expect.any(Blob)]);
    expect(shownNotices()).toHaveLength(1);
    expect(within(firstFailure).getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    expect(
      within(firstFailure).getByRole('button', {
        name: 'Download the report to send it another way',
      }),
    ).not.toBeNull();
    expect(cloudBugReportSendManager.getSnapshot()).toHaveLength(1);
    await failure.getByRole('button', { name: 'Try again' }).click();

    expect((await toastTitled('Thanks for the report!')).description).toContain('PRD-0000');
    expect(posts).toHaveLength(3);
  });

  test('closing a pending retry keeps its next failure actionable', async () => {
    const reply = holdReportReply();
    const busy = () => Response.json({ code: 'synthetic' }, { status: 429 });
    let firstRequest = true;
    const posts = installCloud(async () => {
      if (!firstRequest) return reply.promise;
      firstRequest = false;
      return Response.json({ code: 'synthetic' }, { status: 502 });
    });
    openCloudSendToasts();
    await openReopenableDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await toastTitled("Couldn't send the report");
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    const sending = page.getByRole('dialog', { name: 'Sending report', exact: true });
    await expect.element(sending).toBeVisible();
    const sendingCard = sending.element();
    assert(sendingCard instanceof HTMLElement);
    await Promise.all(sendingCard.getAnimations().map((animation) => animation.finished));
    expect(
      within(sendingCard).queryByRole('button', {
        name: 'Download the report to send it another way',
      }),
    ).toBeNull();
    const exit = await dismissWithPausedExit(sendingCard, () =>
      sending.getByRole('button', { name: 'Close toast' }).click(),
    );
    expect(posts).toHaveLength(2);

    reply.resolve(busy());
    const failure = page.getByRole('dialog', { name: "Couldn't send the report" });
    await expect
      .element(failure)
      .toMatchTextContent(/Reporting is busy\. Please try again in a minute\./);
    expect(sendingCard.isConnected).toBe(true);
    exit.finish();
    await vi.waitFor(() => expect(sendingCard.isConnected).toBe(false));
    expect(failure.element()).not.toHaveAttribute('data-ending-style');
    await expect.element(failure.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    await expect
      .element(
        failure.getByRole('button', {
          name: 'Download the report to send it another way',
        }),
      )
      .toBeInTheDocument();
    await failure.getByRole('button', { name: 'Close toast' }).click();
    expect(cloudBugReportSendManager.getSnapshot()).toHaveLength(0);
  });

  test.each(['the host mounted', 'both updates queued before mount'] as const)(
    'an immediate successful retry keeps the final toast with %s',
    async (host) => {
      let attempt = 0;
      const posts = installCloud(async () => {
        attempt += 1;
        return attempt === 1
          ? Response.json({ code: 'synthetic' }, { status: 502 })
          : Response.json({ reference: 'PRD-0000' });
      });
      if (host === 'the host mounted') openCloudSendToasts();
      else stopCloudSendToasts = installCloudBugReportSendToasts();
      await openReopenableDialog();
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() =>
        expect(cloudBugReportSendManager.getSnapshot()).toMatchObject([{ status: 'failed' }]),
      );
      const [operation] = cloudBugReportSendManager.getSnapshot();
      assert(operation?.status === 'failed');
      const discard = vi.spyOn(cloudBugReportSendManager, 'discard');

      if (host === 'the host mounted') {
        await toastTitled("Couldn't send the report");
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
      } else {
        await expect
          .element(page.getByRole('region', { name: 'Notifications' }))
          .not.toBeInTheDocument();
        cloudBugReportSendManager.retry(operation.operationId);
        await vi.waitFor(() =>
          expect(cloudBugReportSendManager.getSnapshot()).toMatchObject([
            { operationId: operation.operationId, status: 'sent' },
          ]),
        );
        renderWithI18n(<BaseToaster />);
      }
      expect((await toastTitled('Thanks for the report!')).description).toContain('PRD-0000');
      expect(shownNotices().map(({ title }) => title)).toEqual(['Thanks for the report!']);
      expect(posts).toHaveLength(2);
      expect(discard).not.toHaveBeenCalled();
      expect(cloudBugReportSendManager.getSnapshot()).toMatchObject([
        { operationId: operation.operationId, status: 'sent' },
      ]);
    },
  );

  test('a report refused as too large offers the download, not a retry that would fail again', async () => {
    const posts = installCloud(async () => Response.json({ code: 'synthetic' }, { status: 413 }));
    openCloudSendToasts();
    await openReopenableDialog(WITH_SCREENSHOT);
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    const failure = await toastTitled("Couldn't send the report");
    expect(failure.description).toContain(
      'The report was too large to send. Download it to send it another way.',
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Download the report to send it another way' }),
    ).not.toBeNull();
    expect(posts).toHaveLength(1);
  });

  test('a report that may already be filed says so and offers the download, not a retry that could file it twice', async () => {
    const posts = installCloud(async () =>
      Response.json({ code: 'report_outcome_unknown' }, { status: 504 }),
    );
    openCloudSendToasts();
    await openReopenableDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    const unconfirmed = await toastTitled("Couldn't confirm the report");
    expect(unconfirmed.description).toContain(
      "The report may already have been sent, but it couldn't be confirmed, so it won't be sent again.",
    );
    expect(unconfirmed.description).toContain(
      "You don't need to do anything else. If you want, email the file to support@openknowledge.com and mention that it may repeat an earlier report.",
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download the report' })).not.toBeNull();
    expect(posts).toHaveLength(1);
  });

  test('leaving the page while a report is sending asks first, and stops asking once it is sent', async () => {
    const { promise: answer, resolve } = holdReportReply();
    installCloud(() => answer);
    openCloudSendToasts();
    await openReopenableDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await toastTitled('Sending report');
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(leave()).toBe(true);
    resolve(Response.json({ reference: 'PRD-0000' }));
    await toastTitled('Thanks for the report!');
    expect(leave()).toBe(false);
  });

  test('sending closes the dialog at once and the report finishes in the background', async ({
    onTestFinished,
  }) => {
    const { promise: answer, resolve } = holdReportReply();
    installCloud(() => answer);
    openCloudSendToasts();
    const { reopen } = await openReopenableDialog();
    await userEvent.type(screen.getByRole('textbox', { name: /what happened/i }), 'Going out');
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await expect
      .element(page.getByRole('dialog', { name: 'Report a bug' }))
      .not.toBeInTheDocument();
    await toastTitled('Sending report');
    const sending = screen.getByRole('dialog', { name: 'Sending report' });
    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    expect(sending).toHaveAccessibleName('Enviando el informe');
    await act(() => dynamicActivate('en'));
    resolve(Response.json({ reference: 'PRD-0000' }));
    expect((await toastTitled('Thanks for the report!')).description).toContain('PRD-0000');
    await reopen();
    expect(
      (screen.getByRole('textbox', { name: /what happened/i }) as HTMLTextAreaElement).value,
    ).toBe('');
  });

  test('a failed send can still be downloaded, and says so when the file cannot be made', async ({
    onTestFinished,
  }) => {
    const posts = installCloud(async () => Response.json({ code: 'synthetic' }, { status: 502 }));
    openCloudSendToasts();
    await openReopenableDialog(WITH_SCREENSHOT);
    await userEvent.type(
      screen.getByRole('textbox', { name: /what happened/i }),
      'Retained report',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await toastTitled("Couldn't send the report");
    const [operation] = cloudBugReportSendManager.getSnapshot();
    assert(operation?.status === 'failed');
    const discard = vi.spyOn(cloudBugReportSendManager, 'discard');
    const makeUrl = vi.spyOn(URL, 'createObjectURL');
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const failure = page.getByRole('dialog', { name: "Couldn't send the report" });
    const download = failure.getByRole('button', {
      name: 'Download the report to send it another way',
    });
    const button = download.element();
    const card = failure.element();
    expect(button.querySelector('svg')).toBeNull();
    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    expect(card).toHaveAccessibleName('No se pudo enviar el informe');
    expect(button).toHaveAccessibleName('Descarga el informe para enviarlo de otra forma');
    await act(() => dynamicActivate('en'));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await download.click();
      const file = makeUrl.mock.calls[attempt]?.[0];
      const link = clickLink.mock.contexts[attempt];
      assert(file instanceof Blob && link instanceof HTMLAnchorElement);
      expect(link.download).toBe('ok-cloud-bug-report.json');
      expect(link.href).toBe(makeUrl.mock.results[attempt]?.value);
      expect(JSON.parse(await file.text())).toMatchObject({
        ...posts[0]?.metadata,
        note: 'Retained report',
        console: [{ level: 'error', at: 1, message: 'synthetic failure' }],
      });
      expect(cloudBugReportSendManager.getSnapshot()).toEqual([operation]);
      expect(discard).not.toHaveBeenCalled();
      expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't send the report"]);
      await expect.element(failure).toBeVisible();
    }
    expect(posts).toHaveLength(1);

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    makeUrl.mockImplementation(() => {
      throw new Error('synthetic: no object URLs');
    });

    await download.click();

    expect((await toastTitled("Couldn't make the report file.")).description).toBe(
      'Try again, or email support@openknowledge.com and describe what happened.',
    );
    expect(discard).not.toHaveBeenCalled();

    await failure.getByRole('button', { name: 'Close toast' }).click();
    await expect.element(failure).not.toBeInTheDocument();
    expect(discard.mock.calls).toEqual([[operation.operationId]]);
    expect(cloudBugReportSendManager.file(operation.operationId)).toBeUndefined();
    expect(cloudBugReportSendManager.getSnapshot()).toEqual([]);
  });

  test('a report that cannot be put together says nothing was sent and reopens with the description', async ({
    onTestFinished,
  }) => {
    const posts = installCloud();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const opened: Array<string | null> = [];
    const open = () => opened.push(takeReportBugPrefill());
    window.addEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    try {
      openCloudSendToasts();
      await openReopenableDialog({
        screenshot: { ...SCREENSHOT, dataUrl: 'data:image/png;base64,%%%not-base64%%%' },
        pointerMarked: false,
      });
      await userEvent.type(screen.getByRole('textbox', { name: /what happened/i }), 'Keep me');
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

      const failure = await toastTitled("Couldn't put the report together");
      expect(failure.description).toContain('Nothing was sent.');
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(
        screen.queryByRole('button', { name: 'Download the report to send it another way' }),
      ).toBeNull();
      const reopen = screen.getByRole('button', { name: 'Open the report again' });
      const card = screen.getByRole('dialog', { name: "Couldn't put the report together" });
      onTestFinished(() => dynamicActivate('en'));
      await act(() => dynamicActivate('es'));
      expect(card).toHaveAccessibleName('No se pudo preparar el informe');
      expect(screen.getByText(/^No se envió nada\./)).toBeVisible();
      expect(reopen).toHaveAccessibleName('Volver a abrir el informe');
      await userEvent.click(reopen);

      expect(opened).toEqual(['Keep me']);
      expect(posts).toHaveLength(0);
      await vi.waitFor(() => expect(cloudBugReportSendManager.getSnapshot()).toEqual([]));
      await vi.waitFor(() => expect(shownNotices()).toEqual([]));
    } finally {
      window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    }
  });

  test('a ticked recording that cannot be read at Send is named in the thanks, not only the console', async () => {
    const posts = installCloud();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unregister = registerDetailedDiagnosticsProvider({
      summary: async () => ({ entries: 2, bytes: 2048, oldestAt: Date.now() }),
      preview: async () => RECORDED,
      export: async () => {
        throw new DOMException('Blocked', 'UnknownError');
      },
      clear: async () => {},
    });
    try {
      openCloudSendToasts();
      await openReopenableDialog();
      await userEvent.click(toggle('detailedDiagnostics'));
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

      expect((await toastTitled('Thanks for the report!')).description).toContain(
        'The detailed diagnostics could not be read, so the report went without them.',
      );
    } finally {
      act(() => unregister());
    }
    expect(posts[0]?.parts).not.toContain('detailedDiagnostics');
  });

  test('a failed report that carried the recording says its download carries it too', async () => {
    installCloud(async () => Response.json({ code: 'synthetic' }, { status: 502 }));
    const unregister = registerRecording();
    try {
      openCloudSendToasts();
      await openReopenableDialog();
      await userEvent.click(toggle('detailedDiagnostics'));
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

      expect((await toastTitled("Couldn't send the report")).description).toContain(
        'It does contain the detailed diagnostics that went with the report, with known secrets removed.',
      );
    } finally {
      act(() => unregister());
    }
  });

  test('a report that goes away while its failure shows takes its toast with it', async () => {
    installCloud(async () => Response.json({ code: 'synthetic' }, { status: 502 }));
    openCloudSendToasts();
    await openReopenableDialog();
    const liveRegions = recordLiveRegions();
    const title = "Couldn't send the report";
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await toastTitled(title);
    const tray = page.getByRole('region', { name: 'Notifications' }).element();
    const failureWrites = () =>
      liveRegions().filter(
        (event) =>
          event.element === tray && event.kind === 'write' && event.state.text.includes(title),
      );
    await vi.waitFor(() => expect(failureWrites()).toHaveLength(1));
    const discard = vi.spyOn(cloudBugReportSendManager, 'discard');

    for (const operation of cloudBugReportSendManager.getSnapshot())
      cloudBugReportSendManager.discard(operation.operationId);

    await expect.element(page.getByRole('dialog', { name: title })).not.toBeInTheDocument();
    expect(shownNotices()).toEqual([]);
    expect(failureWrites()).toHaveLength(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  test('with the recorder on, detailed diagnostics is offered unticked with what it would send', async () => {
    installCloud();
    const unregister = registerRecording();
    try {
      await openDialog();
      expect(toggle('detailedDiagnostics').getAttribute('aria-checked')).toBe('false');
      const row = document.querySelector<HTMLElement>('[data-consent-item="detailedDiagnostics"]');
      expect(describedText(toggle('detailedDiagnostics'))).toContain(
        "The last half hour of this browser's console messages and errors, sync events, timings and how you used the page. Known secrets are removed, but page names and other text can still appear. Never the text you type or copy.",
      );
      expect(
        within(row as HTMLElement)
          .getByRole('link', { name: /What's recorded/ })
          .getAttribute('href'),
      ).toBe(
        'https://openknowledge.ai/docs/features/cloud-brains#detailed-diagnostics-in-the-browser',
      );
      expect(await within(row as HTMLElement).findByText(/2 entries, 2 KB/)).not.toBeNull();
      expect(describedText(toggle('detailedDiagnostics'))).toContain(
        '2 entries, 2 KB, from the last 5 minutes',
      );
      expect(within(row as HTMLElement).getByText(/from the last 5 minutes/)).not.toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Show the newest entries' }));
      expect(
        await within(row as HTMLElement).findByText(
          /log level=warn message=synthetic sync stalled for doc-1a2b3c4d/,
        ),
      ).not.toBeNull();
    } finally {
      act(() => unregister());
    }
  });

  test('the recording is posted as its own part only when detailed diagnostics is ticked', async () => {
    const posts = installCloud();
    const unregister = registerRecording();
    try {
      const { reopen } = await openReopenableDialog();
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      await reopen();
      await userEvent.click(toggle('detailedDiagnostics'));
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(2));
    } finally {
      act(() => unregister());
    }
    expect(posts[0]?.parts).not.toContain('detailedDiagnostics');
    expect(posts[0]?.metadata.consent.detailedDiagnostics).toBe(false);
    expect(posts[1]?.parts).toContain('detailedDiagnostics');
    expect(posts[1]?.metadata.consent.detailedDiagnostics).toBe(true);
    expect(JSON.parse(posts[1]?.detailedDiagnostics ?? '{}').entries).toEqual(RECORDED);
  });

  test('a retry sends the recording as it was when Send was pressed, not as it is now', async () => {
    let answer = 502;
    const posts = installCloud(async () =>
      answer === 200
        ? Response.json({ reference: 'PRD-0000' })
        : Response.json({ code: 'synthetic' }, { status: answer }),
    );
    let entries: readonly LocalDiagnosticEntry[] = RECORDED;
    const unregister = registerDetailedDiagnosticsProvider({
      summary: async () => ({ entries: entries.length, bytes: 2048, oldestAt: Date.now() }),
      preview: async () => entries,
      export: async () =>
        new Blob([JSON.stringify({ format: 'openknowledge-local-diagnostics', entries })], {
          type: 'application/json',
        }),
      clear: async () => {},
    });
    try {
      openCloudSendToasts();
      await openReopenableDialog();
      await userEvent.click(toggle('detailedDiagnostics'));
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await toastTitled("Couldn't send the report");
      await expect
        .element(page.getByRole('dialog', { name: 'Report a bug' }))
        .not.toBeInTheDocument();
      entries = [{ at: Date.now(), kind: 'page', route: '/workspace/settings' }];
      answer = 200;
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await toastTitled('Thanks for the report!');
    } finally {
      act(() => unregister());
    }
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1]?.detailedDiagnostics ?? '{}').entries).toEqual(RECORDED);
  });

  test('a recording larger than the room left says only its newest entries are sent', async () => {
    installCloud();
    const unregister = registerRecording(3 * 1024 * 1024);
    try {
      await openDialog();
      expect(
        await screen.findByText(/only the newest entries that fit, up to 2\.0 MB, are sent/),
      ).not.toBeNull();
    } finally {
      act(() => unregister());
    }
  });

  test('an empty recording says nothing would be added, and the checkbox says so too', async () => {
    installCloud();
    const unregister = registerDetailedDiagnosticsProvider({
      summary: async () => ({ entries: 0, bytes: 0, oldestAt: null }),
      preview: async () => [],
      export: async () =>
        new Blob([JSON.stringify({ format: 'openknowledge-local-diagnostics', entries: [] })]),
      clear: async () => {},
    });
    try {
      await openDialog();
      const nothing = 'Nothing is recorded in this browser yet, so nothing would be added.';
      expect(await screen.findByText(nothing)).not.toBeNull();
      expect(describedText(toggle('detailedDiagnostics'))).toContain(nothing);
      expect(screen.queryByRole('button', { name: 'Show the newest entries' })).toBeNull();
    } finally {
      act(() => unregister());
    }
  });

  test('a recording that cannot be read says so instead of loading forever', async () => {
    installCloud();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unregister = registerDetailedDiagnosticsProvider({
      summary: async () => {
        throw new DOMException('Blocked', 'UnknownError');
      },
      preview: async () => [],
      export: async () => new Blob(),
      clear: async () => {},
    });
    try {
      await openDialog();
      expect(
        await screen.findByText('The recording could not be read, so it may not be added.'),
      ).not.toBeNull();
      expect(screen.queryByRole('img', { name: 'Checking the recording' })).toBeNull();
    } finally {
      act(() => unregister());
    }
  });

  test('without the recorder the dialog offers no detailed diagnostics', async () => {
    installCloud();
    const dialog = await openDialog();
    expect((await offeredItems(dialog)).map((item) => item.id)).not.toContain(
      'detailedDiagnostics',
    );
  });

  test('a removed screenshot can be added back before sending', async () => {
    const posts = installCloud();
    await openDialog({ capture: WITH_SCREENSHOT });
    const picker = document.querySelector<HTMLInputElement>('input[type="file"][accept*="image/"]');
    if (picker === null) throw new Error('no image picker');
    await userEvent.upload(picker, imageFile('mine.png', 10));
    await userEvent.click(screen.getByRole('button', { name: 'Remove automatic screenshot' }));
    expect(screen.getByText('Automatic screenshot removed.')).not.toBeNull();
    expect(screen.getByText('mine.png')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add it back' }));
    expect(screen.getByRole('button', { name: 'Enlarge automatic screenshot' })).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.parts).toEqual(expect.arrayContaining(['screenshot', 'screenshots']));
  });

  test('the automatic screenshot gives way when attached images fill what the intake accepts', async () => {
    const posts = installCloud();
    await openDialog({ capture: WITH_SCREENSHOT });
    const picker = document.querySelector<HTMLInputElement>('input[type="file"][accept*="image/"]');
    if (picker === null) throw new Error('no image picker');
    await userEvent.upload(picker, [
      imageFile('a.png', 10),
      imageFile('b.png', 10),
      imageFile('c.png', 10),
    ]);
    expect(
      screen.getByText('The automatic screenshot was left out to make room for your images.'),
    ).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.parts).toEqual(['console', 'report', 'screenshots']);
    expect(posts[0]?.metadata.consent.screenshot).toBe(false);
  });

  test('a document-history tick does not carry over to the next time the dialog opens', async () => {
    const posts = installCloud();
    bindPageAccount('account-synthetic');
    const release = showReportableDocument({ brainId: 'brain-synthetic', documentId: 'doc-a' });
    try {
      const { reopen } = await openReopenableDialog();
      await userEvent.click(toggle('documentHistory'));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await reopen();
      expect(toggle('documentHistory').getAttribute('aria-checked')).toBe('false');
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
    } finally {
      act(() => release());
      resetPageAccountForTests();
    }
    expect(posts[0]?.metadata.documentHistory).toBeUndefined();
  });

  test('on a touch device the dialog offers shake reporting and changes it through the page', async () => {
    installCloud();
    const requests: boolean[] = [];
    const listeners = new Set<() => void>();
    let state: 'off' | 'on' | 'needs-permission' | 'denied' = 'needs-permission';
    const bridge = Reflect.get(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      ...bridge,
      shake: {
        state: () => state,
        persistent: () => true,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        setEnabled: async (enabled: boolean) => {
          requests.push(enabled);
          state = enabled ? 'on' : 'off';
          for (const listener of listeners) listener();
          return state;
        },
      },
    });
    await openDialog();
    const shake = screen.getByRole('switch', { name: 'Shake to report a bug' });
    expect(
      screen.getByText('Turn on to allow motion access. Nothing is sent by shaking.'),
    ).not.toBeNull();
    await userEvent.click(shake);
    await vi.waitFor(() => expect(shake.getAttribute('aria-checked')).toBe('true'));
    expect(requests).toEqual([true]);
    expect(screen.getByText('Shake your device to open this report from anywhere.')).not.toBeNull();
  });

  test('without motion support the dialog offers no shake setting', async () => {
    installCloud();
    await openDialog();
    expect(screen.queryByRole('switch', { name: 'Shake to report a bug' })).toBeNull();
  });
});
