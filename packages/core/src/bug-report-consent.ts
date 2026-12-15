import type { OkDesktopBridge } from './desktop-bridge.ts';
import type { OkBugReportSendMetadata } from './logger-types.ts';

export const BUG_REPORT_HOSTS = ['desktop', 'cloud-web', 'cloud-widget'] as const;

export type BugReportHost = (typeof BUG_REPORT_HOSTS)[number];

export type BugReportTier = 'base' | 'detailed';

export type BugReportItemControl = 'included' | 'removable' | 'toggle' | 'action';

export type BugReportAvailability =
  | 'always'
  | 'never'
  | 'screenshot-captured'
  | 'screen-capture-supported'
  | 'crash-dump-found'
  | 'opened-from-chat'
  | 'signed-in-document-open'
  | 'detailed-diagnostics-provider'
  | 'signed-in'
  | 'signed-out';

export interface BugReportHostContext {
  readonly screenshotCaptured: boolean;
  readonly screenCaptureSupported: boolean;
  readonly crashDumpFound: boolean;
  readonly openedFromChat: boolean;
  readonly documentOpen: boolean;
  readonly detailedDiagnosticsProvider: boolean;
  readonly signedIn: boolean;
}

export interface BugReportItemCopy {
  readonly label: string;
  readonly description: string;
  readonly details?: string;
}

export type DesktopBugReportField =
  | keyof Parameters<OkDesktopBridge['bugReport']['create']>[0]
  | keyof OkBugReportSendMetadata;

export interface BugReportItemDefinition {
  readonly tier: BugReportTier;
  readonly control: BugReportItemControl;
  readonly defaultIncluded: boolean;
  readonly recommendedAfterCrash: boolean;
  readonly availability: Readonly<Record<BugReportHost, BugReportAvailability>>;
  readonly copy: BugReportItemCopy;
  readonly hostCopy?: Readonly<Partial<Record<BugReportHost, BugReportItemCopy>>>;
  readonly payload: {
    readonly desktop: readonly DesktopBugReportField[];
    readonly cloud: readonly string[];
  };
}

const CLOUD_WIDGET_SCREEN_RECORDING_COPY = {
  label: 'Screen recording',
  description:
    'Records your screen for up to a minute, only when you choose to. It also logs your keys and clicks, never the text you type. Not redacted.',
} as const satisfies BugReportItemCopy;

const CLOUD_WEB_SCREEN_RECORDING_COPY = {
  label: 'Screen recording',
  description:
    'Records your screen for up to a minute, only when you choose to. It also logs your keys and clicks, never the text you type. It also measures how smoothly the page runs. Not redacted.',
} as const satisfies BugReportItemCopy;

export const BUG_REPORT_ITEMS = {
  screenshot: {
    tier: 'base',
    control: 'removable',
    defaultIncluded: true,
    recommendedAfterCrash: false,
    availability: {
      desktop: 'screenshot-captured',
      'cloud-web': 'screenshot-captured',
      'cloud-widget': 'screenshot-captured',
    },
    copy: {
      label: 'Automatic screenshot',
      description: 'Captured before this dialog. Not redacted. Check the image before sharing.',
    },
    payload: { desktop: ['includeScreenshot'], cloud: ['screenshot'] },
  },
  environment: {
    tier: 'base',
    control: 'included',
    defaultIncluded: true,
    recommendedAfterCrash: false,
    availability: { desktop: 'never', 'cloud-web': 'always', 'cloud-widget': 'always' },
    copy: {
      label: 'App, browser and system details',
      description:
        'The kind of page you were on, the app build, your browser or operating system, and trace and session IDs.',
    },
    payload: { desktop: [], cloud: ['route', 'events'] },
  },
  errors: {
    tier: 'base',
    control: 'included',
    defaultIncluded: true,
    recommendedAfterCrash: false,
    availability: { desktop: 'always', 'cloud-web': 'always', 'cloud-widget': 'always' },
    copy: {
      label: 'Recent errors and warnings',
      description: 'Known secrets are scrubbed, but other sensitive information may remain.',
    },
    payload: { desktop: [], cloud: ['console'] },
  },
  appLogs: {
    tier: 'base',
    control: 'included',
    defaultIncluded: true,
    recommendedAfterCrash: false,
    availability: { desktop: 'always', 'cloud-web': 'never', 'cloud-widget': 'never' },
    copy: {
      label: 'Logs & system info',
      description: 'OpenKnowledge logs from this computer, with document names hidden.',
    },
    payload: { desktop: ['level'], cloud: [] },
  },
  accountEmail: {
    tier: 'base',
    control: 'included',
    defaultIncluded: true,
    recommendedAfterCrash: false,
    availability: { desktop: 'signed-in', 'cloud-web': 'signed-in', 'cloud-widget': 'signed-in' },
    copy: {
      label: 'Your account email',
      description: 'The email of the account you are signed in with, so we can follow up.',
    },
    payload: { desktop: ['email'], cloud: [] },
  },
  detailedDiagnostics: {
    tier: 'detailed',
    control: 'toggle',
    defaultIncluded: false,
    recommendedAfterCrash: true,
    availability: {
      desktop: 'always',
      'cloud-web': 'detailed-diagnostics-provider',
      'cloud-widget': 'never',
    },
    copy: {
      label: 'Detailed diagnostics',
      description:
        'Adds telemetry, server state, and runtime info when available. Credentials are always removed; document names, if included, appear in cleartext (not redacted).',
    },
    hostCopy: {
      'cloud-web': {
        label: 'Detailed diagnostics',
        description:
          "This browser's recording of the last half hour: console messages and errors, connection and sync events, timings and how you used the page. Recognized secrets are removed, but messages and errors can still contain page names and other text. Keys that type text and clipboard contents are never recorded.",
        details:
          "This browser's recording of the last half hour: console messages and errors, connection and sync events, timings, the screens shown, the edits made in pages by kind, size and position, never their text, and sudden scroll jumps, plus the last 10 minutes of clicks, shortcuts, the Home, End, Page Up and Page Down keys, arrow keys held with a modifier key, F or G held with Control or Command, scrolling, and copy and paste. Keys that type text, the labels of what you click and clipboard contents are never recorded. In messages and errors, recognized secrets are removed and the names of pages opened in this tab are replaced by labels where they are recognized, but page names and other text can still appear, and a label can sometimes confirm a guessed page name. It also notes whether each Ask AI message was sent or held, never its text, and a short fingerprint of a block's source each time the editor switches it between raw source and its formatted view. Someone who guesses a block's exact source can check the guess against its fingerprint. To help tell a crash from a normal close, it also notes the tab's health. Every 30 seconds and when you switch away, it notes the tab's memory use, element count and the editors it keeps in memory. It notes when the tab is hidden or shown, when the browser freezes, resumes or restores it, and when you close it, reload it or go to another address in it. When the tab loads, it notes how it was opened and whether the browser had unloaded it to save memory. It also notes whether the tab's last load ended without you closing it, reloading it or going elsewhere, and when that load started, was last seen and froze, its memory use when last seen, and the length, match count, document size and timing of its last Find in the visual editor. Each Find in the visual editor, the skill viewer or a skill's preview is noted by the length of your search and its match count, never what you searched for, with the document's size and, in the visual editor, whether Match case or Whole word was on.",
      },
    },
    payload: { desktop: ['level', 'localDiagnostics'], cloud: ['detailedDiagnostics'] },
  },
  documentHistory: {
    tier: 'detailed',
    control: 'toggle',
    defaultIncluded: false,
    recommendedAfterCrash: false,
    availability: {
      desktop: 'never',
      'cloud-web': 'signed-in-document-open',
      'cloud-widget': 'never',
    },
    copy: {
      label: "This document's recent history",
      description:
        "Lets the OpenKnowledge team look at this document's changes from the last 24 hours on our servers. Nothing from the document is sent from your browser.",
    },
    payload: { desktop: [], cloud: ['documentHistory'] },
  },
  agentConversation: {
    tier: 'detailed',
    control: 'toggle',
    defaultIncluded: false,
    recommendedAfterCrash: false,
    availability: { desktop: 'opened-from-chat', 'cloud-web': 'never', 'cloud-widget': 'never' },
    copy: {
      label: 'This conversation',
      description:
        "The chat's messages, tool calls, and their output, so we can see what the agent did. It may contain document content.",
    },
    payload: { desktop: ['agentChatThreadId'], cloud: [] },
  },
  crashDump: {
    tier: 'detailed',
    control: 'toggle',
    defaultIncluded: false,
    recommendedAfterCrash: true,
    availability: { desktop: 'crash-dump-found', 'cloud-web': 'never', 'cloud-widget': 'never' },
    copy: {
      label: 'Crash dump',
      description:
        "A memory snapshot from the crash, and the artifact that helps us most. It can contain document content and can't be redacted.",
    },
    payload: { desktop: ['includeCrashDump', 'crashEventId'], cloud: [] },
  },
  screenRecording: {
    tier: 'detailed',
    control: 'action',
    defaultIncluded: false,
    recommendedAfterCrash: false,
    availability: {
      desktop: 'screen-capture-supported',
      'cloud-web': 'screen-capture-supported',
      'cloud-widget': 'screen-capture-supported',
    },
    copy: {
      label: 'Screen recording',
      description: 'Records your screen for up to a minute, only when you choose to. Not redacted.',
    },
    hostCopy: {
      'cloud-web': CLOUD_WEB_SCREEN_RECORDING_COPY,
      'cloud-widget': CLOUD_WIDGET_SCREEN_RECORDING_COPY,
    },
    payload: {
      desktop: ['recording'],
      cloud: ['recording', 'recordingInput', 'recordingPerformance'],
    },
  },
  contactEmail: {
    tier: 'detailed',
    control: 'toggle',
    defaultIncluded: false,
    recommendedAfterCrash: false,
    availability: {
      desktop: 'signed-out',
      'cloud-web': 'signed-out',
      'cloud-widget': 'signed-out',
    },
    copy: {
      label: 'Share your email for followups',
      description: 'Only used to follow up on this report.',
    },
    payload: { desktop: ['email'], cloud: ['email'] },
  },
} as const satisfies Record<string, BugReportItemDefinition>;

export type BugReportItemId = keyof typeof BUG_REPORT_ITEMS;

export const BUG_REPORT_ITEM_IDS = Object.keys(BUG_REPORT_ITEMS) as readonly BugReportItemId[];

export type BugReportConsentItemId = {
  [Id in BugReportItemId]: (typeof BUG_REPORT_ITEMS)[Id]['control'] extends 'included' ? never : Id;
}[BugReportItemId];

export const BUG_REPORT_CONSENT_ITEM_IDS = BUG_REPORT_ITEM_IDS.filter(
  (id): id is BugReportConsentItemId => BUG_REPORT_ITEMS[id].control !== 'included',
);

export type BugReportConsent = Readonly<Record<BugReportConsentItemId, boolean>>;

export type BugReportSelection = Readonly<Partial<Record<BugReportConsentItemId, boolean>>>;

export const DOCUMENT_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isBugReportItemAvailable(
  availability: BugReportAvailability,
  context: BugReportHostContext,
): boolean {
  switch (availability) {
    case 'always':
      return true;
    case 'never':
      return false;
    case 'screenshot-captured':
      return context.screenshotCaptured;
    case 'screen-capture-supported':
      return context.screenCaptureSupported;
    case 'crash-dump-found':
      return context.crashDumpFound;
    case 'opened-from-chat':
      return context.openedFromChat;
    case 'signed-in-document-open':
      return context.signedIn && context.documentOpen;
    case 'detailed-diagnostics-provider':
      return context.detailedDiagnosticsProvider;
    case 'signed-in':
      return context.signedIn;
    case 'signed-out':
      return !context.signedIn;
  }
}

export function bugReportItemsFor(
  host: BugReportHost,
  context: BugReportHostContext,
): readonly BugReportItemId[] {
  return BUG_REPORT_ITEM_IDS.filter((id) =>
    isBugReportItemAvailable(BUG_REPORT_ITEMS[id].availability[host], context),
  );
}

export function bugReportItemCopy(id: BugReportItemId, host: BugReportHost): BugReportItemCopy {
  const item: BugReportItemDefinition = BUG_REPORT_ITEMS[id];
  return item.hostCopy?.[host] ?? item.copy;
}

export function initialBugReportSelection(): BugReportConsent {
  return Object.fromEntries(
    BUG_REPORT_CONSENT_ITEM_IDS.map((id) => [id, BUG_REPORT_ITEMS[id].defaultIncluded]),
  ) as Record<BugReportConsentItemId, boolean>;
}

export function bugReportConsent(
  offered: readonly BugReportItemId[],
  selection: BugReportSelection,
): BugReportConsent {
  return Object.fromEntries(
    BUG_REPORT_CONSENT_ITEM_IDS.map((id) => [id, offered.includes(id) && selection[id] === true]),
  ) as Record<BugReportConsentItemId, boolean>;
}

export const CLOUD_REPORT_PARTS = {
  report: 'report',
  console: 'console',
  screenshot: 'screenshot',
  images: 'screenshots',
  recording: 'recording',
  detailedDiagnostics: 'detailedDiagnostics',
  recordingInput: 'recordingInput',
  recordingPerformance: 'recordingPerformance',
} as const;

export const CLOUD_REPORT_CONSOLE_BYTES = 32 * 1024;

export const CLOUD_REPORT_METADATA_BYTES = 16 * 1024;

export const CLOUD_REPORT_NOTE_CHARS = 4000;

export const CLOUD_REPORT_MULTIPART_BYTES = 4_500_000 - 64 * 1024;

export const CLOUD_REPORT_DETAILED_DIAGNOSTICS_BYTES = 2 * 1024 * 1024;

export const CLOUD_REPORT_RECORDING_INPUT_BYTES = 32 * 1024;

export const CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES = 256 * 1024;

export const CLOUD_REPORT_MULTIPART_OVERHEAD_BYTES =
  CLOUD_REPORT_METADATA_BYTES +
  CLOUD_REPORT_CONSOLE_BYTES +
  CLOUD_REPORT_RECORDING_INPUT_BYTES +
  16 * 1024;

export interface CloudReportDocumentHistory {
  readonly brainId: string;
  readonly documentId: string;
  readonly since: number;
  readonly until: number;
}

export interface CloudReportMetadata {
  readonly note: string;
  readonly route: string;
  readonly events: readonly unknown[];
  readonly consent: BugReportConsent;
  readonly email?: string;
  readonly documentHistory?: CloudReportDocumentHistory;
}

export const CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY = '__okCloudDiagnostics';

export const CLOUD_REPORT_APP_ATTRIBUTE = 'data-ok-cloud-report-app';

export interface CloudDiagnosticsSnapshot {
  readonly route: string;
  readonly events: readonly unknown[];
  readonly console: readonly unknown[];
}

export type CloudShakeState = 'off' | 'on' | 'needs-permission' | 'denied';

export interface CloudShakeControl {
  state(): CloudShakeState;
  persistent(): boolean;
  setEnabled(enabled: boolean): Promise<CloudShakeState>;
  subscribe(listener: () => void): () => void;
}

export interface CloudDiagnosticsBridge {
  snapshot(): CloudDiagnosticsSnapshot;
  capture(): Promise<Blob | null>;
  readonly shake?: CloudShakeControl;
}

export function cloudDiagnosticsBridge(view: object): CloudDiagnosticsBridge | null {
  const candidate: unknown = Reflect.get(view, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
  if (typeof candidate !== 'object' || candidate === null) return null;
  const snapshot: unknown = Reflect.get(candidate, 'snapshot');
  const capture: unknown = Reflect.get(candidate, 'capture');
  if (typeof snapshot !== 'function' || typeof capture !== 'function') return null;
  return candidate as CloudDiagnosticsBridge;
}
