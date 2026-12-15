import type { BugReportHost, BugReportItemId } from '@inkeep/openknowledge-core/bug-report-consent';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';

export interface BugReportItemMessages {
  readonly label: MessageDescriptor;
  readonly description: MessageDescriptor;
  readonly details?: MessageDescriptor;
}

export const BUG_REPORT_ITEM_MESSAGES = {
  screenshot: {
    label: msg`Automatic screenshot`,
    description: msg`Captured before this dialog. Not redacted. Check the image before sharing.`,
  },
  environment: {
    label: msg`App, browser and system details`,
    description: msg`The kind of page you were on, the app build, your browser or operating system, and trace and session IDs.`,
  },
  errors: {
    label: msg`Recent errors and warnings`,
    description: msg`Known secrets are scrubbed, but other sensitive information may remain.`,
  },
  appLogs: {
    label: msg`Logs & system info`,
    description: msg`OpenKnowledge logs from this computer, with document names hidden.`,
  },
  accountEmail: {
    label: msg`Your account email`,
    description: msg`The email of the account you are signed in with, so we can follow up.`,
  },
  detailedDiagnostics: {
    label: msg`Detailed diagnostics`,
    description: msg`Adds telemetry, server state, and runtime info when available. Credentials are always removed; document names, if included, appear in cleartext (not redacted).`,
  },
  documentHistory: {
    label: msg`This document's recent history`,
    description: msg`Lets the OpenKnowledge team look at this document's changes from the last 24 hours on our servers. Nothing from the document is sent from your browser.`,
  },
  agentConversation: {
    label: msg`This conversation`,
    description: msg`The chat's messages, tool calls, and their output, so we can see what the agent did. It may contain document content.`,
  },
  crashDump: {
    label: msg`Crash dump`,
    description: msg`A memory snapshot from the crash, and the artifact that helps us most. It can contain document content and can't be redacted.`,
  },
  screenRecording: {
    label: msg`Screen recording`,
    description: msg`Records your screen for up to a minute, only when you choose to. Not redacted.`,
  },
  contactEmail: {
    label: msg`Share your email for followups`,
    description: msg`Only used to follow up on this report.`,
  },
} as const satisfies Record<BugReportItemId, BugReportItemMessages>;

const CLOUD_WIDGET_SCREEN_RECORDING_MESSAGES = {
  label: msg`Screen recording`,
  description: msg`Records your screen for up to a minute, only when you choose to. It also logs your keys and clicks, never the text you type. Not redacted.`,
} as const satisfies BugReportItemMessages;

const CLOUD_WEB_SCREEN_RECORDING_MESSAGES = {
  label: msg`Screen recording`,
  description: msg`Records your screen for up to a minute, only when you choose to. It also logs your keys and clicks, never the text you type. It also measures how smoothly the page runs. Not redacted.`,
} as const satisfies BugReportItemMessages;

export const BUG_REPORT_HOST_ITEM_MESSAGES = {
  'cloud-web': {
    screenRecording: CLOUD_WEB_SCREEN_RECORDING_MESSAGES,
    detailedDiagnostics: {
      label: msg`Detailed diagnostics`,
      description: msg`This browser's recording of the last half hour: console messages and errors, connection and sync events, timings and how you used the page. Recognized secrets are removed, but messages and errors can still contain page names and other text. Keys that type text and clipboard contents are never recorded.`,
      details: msg`This browser's recording of the last half hour: console messages and errors, connection and sync events, timings, the screens shown, the edits made in pages by kind, size and position, never their text, and sudden scroll jumps, plus the last 10 minutes of clicks, shortcuts, the Home, End, Page Up and Page Down keys, arrow keys held with a modifier key, F or G held with Control or Command, scrolling, and copy and paste. Keys that type text, the labels of what you click and clipboard contents are never recorded. In messages and errors, recognized secrets are removed and the names of pages opened in this tab are replaced by labels where they are recognized, but page names and other text can still appear, and a label can sometimes confirm a guessed page name. It also notes whether each Ask AI message was sent or held, never its text, and a short fingerprint of a block's source each time the editor switches it between raw source and its formatted view. Someone who guesses a block's exact source can check the guess against its fingerprint. To help tell a crash from a normal close, it also notes the tab's health. Every 30 seconds and when you switch away, it notes the tab's memory use, element count and the editors it keeps in memory. It notes when the tab is hidden or shown, when the browser freezes, resumes or restores it, and when you close it, reload it or go to another address in it. When the tab loads, it notes how it was opened and whether the browser had unloaded it to save memory. It also notes whether the tab's last load ended without you closing it, reloading it or going elsewhere, and when that load started, was last seen and froze, its memory use when last seen, and the length, match count, document size and timing of its last Find in the visual editor. Each Find in the visual editor, the skill viewer or a skill's preview is noted by the length of your search and its match count, never what you searched for, with the document's size and, in the visual editor, whether Match case or Whole word was on.`,
    },
  },
  'cloud-widget': {
    screenRecording: CLOUD_WIDGET_SCREEN_RECORDING_MESSAGES,
  },
} as const satisfies Partial<
  Record<BugReportHost, Partial<Record<BugReportItemId, BugReportItemMessages>>>
>;

export function bugReportItemMessages(
  id: BugReportItemId,
  host: BugReportHost,
): BugReportItemMessages {
  const hosted: Partial<
    Record<BugReportHost, Partial<Record<BugReportItemId, BugReportItemMessages>>>
  > = BUG_REPORT_HOST_ITEM_MESSAGES;
  return hosted[host]?.[id] ?? BUG_REPORT_ITEM_MESSAGES[id];
}
