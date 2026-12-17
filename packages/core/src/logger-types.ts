import type { ReportSidecarState } from './bug-report-sidecar/schema.ts';

export type Loggable =
  | string
  | number
  | boolean
  | null
  | undefined
  | Loggable[]
  | { [key: string]: Loggable };

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug';

export const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
] as const satisfies readonly LogLevel[];

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
  readonly cause?: SerializedError | SerializedErrorTruncation;
}

export interface SerializedErrorTruncation {
  readonly name: 'SerializedError.CauseDepthExceeded' | 'SerializedError.CauseCycle';
  readonly message: string;
}

export type ClassifiedPath = string & { readonly __brand: 'ClassifiedPath' };

export interface LogPayload {
  readonly [key: string]: Loggable;
}

export interface BundleRedaction {
  readonly file: string;
  readonly lineCount: number;
  readonly patterns: string[];
}

export type BundleLogSelection = 'unscoped' | 'matched' | 'widened';

export interface BundleManifest {
  readonly generatedAt: string;
  readonly disciplineVersion: string;
  readonly projectSlug: string | null;
  readonly logSelection: BundleLogSelection;
  readonly files: string[];
  readonly redactions: BundleRedaction[];
  readonly sysinfo: Record<string, Loggable>;
}

export type ReportBundleLevel = 'standard' | 'full';

export interface ReportBundleSummary {
  level: ReportBundleLevel;
  systemWide: boolean;
  projectSlug: string | null;
  logSelection: BundleLogSelection;
  files: string[];
  redactions: BundleRedaction[];
  redactedLineCount: number;
  generatedAt: string;
}

export const BUG_REPORT_SCREENSHOT_ZIP_NAME = 'screenshot.png';
export const BUG_REPORT_SCREENSHOT_ZIP_ENTRY = `extra/${BUG_REPORT_SCREENSHOT_ZIP_NAME}`;

export const BUG_REPORT_ATTACHMENTS_ZIP_DIR = 'attachments';
export const BUG_REPORT_ATTACHMENTS_ZIP_PREFIX = `extra/${BUG_REPORT_ATTACHMENTS_ZIP_DIR}/`;

export const MAX_BUG_REPORT_ATTACHMENTS = 3;
export const MAX_BUG_REPORT_ATTACHMENTS_TOTAL_BYTES = 3 * 1024 * 1024;

export const MAX_BUNDLED_LEDGER_REPORTS = 25;

export const BUG_REPORT_ATTACHMENT_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type OkImageAttachmentContentType = (typeof BUG_REPORT_ATTACHMENT_CONTENT_TYPES)[number];

export const BUG_REPORT_ATTACHMENT_EXTENSIONS: Record<OkImageAttachmentContentType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

export function isBugReportAttachmentEntry(name: string): boolean {
  return name.startsWith(BUG_REPORT_ATTACHMENTS_ZIP_PREFIX);
}

export const BUG_REPORT_RECORDING_CONTENT_TYPES = ['video/webm', 'video/mp4'] as const;

export type OkBugReportRecordingContentType = (typeof BUG_REPORT_RECORDING_CONTENT_TYPES)[number];

export const BUG_REPORT_RECORDING_EXTENSIONS: Record<OkBugReportRecordingContentType, string> = {
  'video/webm': 'webm',
  'video/mp4': 'mp4',
};

export const BUG_REPORT_RECORDING_MIME_PREFERENCE = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
] as const;

export const MAX_BUG_REPORT_RECORDING_BYTES = 16 * 1024 * 1024;
export const MAX_BUG_REPORT_RECORDING_MS = 60_000;

const BUG_REPORT_RECORDING_ZIP_STEM = 'recording';

export function bugReportRecordingZipName(contentType: OkBugReportRecordingContentType): string {
  return `${BUG_REPORT_RECORDING_ZIP_STEM}.${BUG_REPORT_RECORDING_EXTENSIONS[contentType]}`;
}

export function isBugReportRecordingContentType(
  value: unknown,
): value is OkBugReportRecordingContentType {
  return (
    typeof value === 'string' &&
    (BUG_REPORT_RECORDING_CONTENT_TYPES as readonly string[]).includes(value)
  );
}

export function bugReportRecordingBaseType(type: unknown): OkBugReportRecordingContentType | null {
  if (typeof type !== 'string') return null;
  const base = (type.split(';')[0] ?? '').trim().toLowerCase();
  return isBugReportRecordingContentType(base) ? base : null;
}

export function isBugReportRecordingEntry(name: string): boolean {
  return BUG_REPORT_RECORDING_CONTENT_TYPES.some(
    (contentType) => name === `extra/${bugReportRecordingZipName(contentType)}`,
  );
}

export const BUG_REPORT_LOCAL_DIAGNOSTICS_ZIP_NAME = 'local-diagnostics.json';
export const MAX_BUG_REPORT_LOCAL_DIAGNOSTICS_BYTES = 12 * 1024 * 1024;

export function isBugReportLocalDiagnosticsEntry(name: string): boolean {
  return name === `extra/${BUG_REPORT_LOCAL_DIAGNOSTICS_ZIP_NAME}`;
}

export interface OkBugReportRecordingInput {
  contentType: OkBugReportRecordingContentType;
  bytes: Uint8Array;
}

export const BUG_REPORT_AGENT_CHAT_ZIP_DIR = 'agent-chat';
const BUG_REPORT_AGENT_CHAT_ZIP_PREFIX = `extra/${BUG_REPORT_AGENT_CHAT_ZIP_DIR}/`;

export function isBugReportAgentChatEntry(name: string): boolean {
  return name.startsWith(BUG_REPORT_AGENT_CHAT_ZIP_PREFIX);
}

export const MINIDUMP_FILE_EXTENSION = '.dmp';

const BUG_REPORT_EXTRA_ZIP_PREFIX = 'extra/';

export function isBugReportCrashDumpEntry(name: string): boolean {
  if (!name.startsWith(BUG_REPORT_EXTRA_ZIP_PREFIX) || !name.endsWith(MINIDUMP_FILE_EXTENSION)) {
    return false;
  }
  return !name.slice(BUG_REPORT_EXTRA_ZIP_PREFIX.length).includes('/');
}

export interface OkBugReportScreenshot {
  dataUrl: string;
  width: number;
  height: number;
}

export type OkBugReportCreateResult =
  | {
      ok: true;
      zipPath: string;
      zipSizeBytes: number;
      summary: ReportBundleSummary;
    }
  | { ok: false; error: string };

export const BUG_REPORT_CONTACT_EMAIL_MAX_LENGTH = 320;

export interface OkBugReportSendMetadata {
  level: ReportBundleLevel;
  systemWide: boolean;
  projectSlug: string | null;
  note?: string;
  email?: string;
}

export type OkBugReportSendFallbackReason = 'email-draft' | 'send-failed' | 'send-in-flight';

export type OkBugReportSendResult =
  | { ok: true; reference: string }
  | { ok: false; reason: OkBugReportSendFallbackReason; fallback: { mailtoUrl: string } };

export type OkBugReportCrashDetectedEvent =
  | {
      eventId: string;
      kind: 'render-process-gone';
      context: { reason: string; exitCode?: number };
      minidumpAvailable: boolean;
    }
  | {
      eventId: string;
      kind: 'child-process-gone';
      context: { reason: string; processType: string; name?: string; exitCode?: number };
      minidumpAvailable: boolean;
    }
  | {
      eventId: string;
      kind: 'boot';
      context: { dirtyShutdown: boolean; newMinidumps: number };
      minidumpAvailable: boolean;
      crashedAppVersion?: string;
      crashedAt?: string;
    };

export type OkBugReportCrashAckResult = { ok: true } | { ok: false; error: string };

export interface OkBugReportCrashDumpAvailability {
  available: boolean;
}

export interface OkBugReportListRow {
  id: string;
  createdAt: string;
  bundleLevel: ReportBundleLevel | 'unknown';
  state: ReportSidecarState;
  zipBytes: number;
  zipDeleted: boolean;
  zipExists: boolean;
  systemWide: boolean;
  projectSlug: string | null;
  reference?: string;
  lastError?: { reason: string; at: string };
  attemptsCount: number;
  note?: string;
  zipPath: string;
  retryable: boolean;
  degraded: boolean;
}

export type OkBugReportListResult =
  | { ok: true; reports: OkBugReportListRow[] }
  | { ok: false; reason: string };

export type OkBugReportDeleteResult =
  | { ok: true }
  | { ok: false; reason: 'id-invalid' | 'in-flight' | 'not-found' | 'io-error' };
