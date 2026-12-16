import type { BugReportHost, BugReportItemId } from '@inkeep/openknowledge-core/bug-report-consent';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';

export interface BugReportItemMessages {
  readonly label: MessageDescriptor;
  readonly description: MessageDescriptor;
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
    description: msg`OpenKnowledge logs from this computer. They can include the names of your documents, files and folders, and the notes you wrote in earlier bug reports.`,
  },
  accountEmail: {
    label: msg`Your account email`,
    description: msg`The email of the account you are signed in with, so we can follow up.`,
  },
  detailedDiagnostics: {
    label: msg`Detailed diagnostics`,
    description: msg`Adds telemetry, server state and runtime details when available. Credentials are removed, but document names can appear.`,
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
      description: msg`The last half hour of this browser's console messages and errors, sync events, timings and how you used the page. Known secrets are removed, but page names and other text can still appear. Never the text you type or copy.`,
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
