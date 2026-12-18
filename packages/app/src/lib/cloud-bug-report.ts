import {
  type BugReportConsent,
  CLOUD_REPORT_CONSOLE_BYTES,
  CLOUD_REPORT_DETAILED_DIAGNOSTICS_BYTES,
  CLOUD_REPORT_METADATA_BYTES,
  CLOUD_REPORT_MULTIPART_BYTES,
  CLOUD_REPORT_MULTIPART_OVERHEAD_BYTES,
  CLOUD_REPORT_PARTS,
  CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES,
  type CloudDiagnosticsBridge,
  type CloudReportDocumentHistory,
  type CloudReportMetadata,
  DOCUMENT_HISTORY_WINDOW_MS,
} from '@inkeep/openknowledge-core/bug-report-consent';
import {
  CLOUD_SCREEN_RECORDING_BITS_PER_SECOND,
  SCREEN_RECORDING_CAPTURE,
  type ScreenRecording,
  screenRecordingAllowedMs,
  screenRecordingHeadroomBytes,
} from '@inkeep/openknowledge-core/bug-report-recorder';
import {
  bugReportRecordingZipName,
  MAX_BUG_REPORT_RECORDING_BYTES,
  MAX_BUG_REPORT_RECORDING_MS,
  type OkBugReportScreenshot,
} from '@inkeep/openknowledge-core/logger-types';
import { scrubSecrets } from '@inkeep/openknowledge-core/logging/secret-scrub';
import { LOCAL_DIAGNOSTIC_EXPORT_FORMAT } from './local-diagnostics/diagnostic-entry';

export const CLOUD_BUG_REPORT_PATH = '/v1/diagnostics/report';

async function answersOutcomeUnknown(response: Response): Promise<boolean> {
  const value: unknown = await response.json().catch(() => null);
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'code') === 'report_outcome_unknown'
  );
}

export interface CloudBugReportDraft {
  readonly note: string;
  readonly consent: BugReportConsent;
  readonly screenshot: OkBugReportScreenshot | null;
  readonly images: readonly File[];
  readonly recording: ScreenRecording | null;
  readonly email: string | null;
  readonly document: Pick<CloudReportDocumentHistory, 'brainId' | 'documentId'> | null;
  readonly detailedDiagnostics: { export(): Promise<Blob> } | null;
}

export type CloudBugReportResult =
  | { readonly status: 'sent'; readonly reference: string }
  | { readonly status: 'busy' }
  | { readonly status: 'too-large' }
  | { readonly status: 'unconfirmed' }
  | { readonly status: 'failed' };

export type CloudDetailedDiagnosticsOutcome =
  | 'not-ticked'
  | 'included'
  | 'empty'
  | 'no-room'
  | 'unreadable';

export interface PreparedCloudBugReport {
  readonly body: FormData;
  readonly timeoutMs: number;
  readonly detailedDiagnostics: CloudDetailedDiagnosticsOutcome;
  downloadFile(): Blob;
}

export const CLOUD_APP_REPORT_OVERHEAD_BYTES =
  CLOUD_REPORT_MULTIPART_OVERHEAD_BYTES + CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES;

const CLOUD_RECORDING_HEADROOM_BYTES = screenRecordingHeadroomBytes(
  CLOUD_SCREEN_RECORDING_BITS_PER_SECOND,
  SCREEN_RECORDING_CAPTURE.timesliceMs,
);

export function cloudRecordingLimits(otherPartBytes: number) {
  const maxBytes = Math.max(
    0,
    Math.min(
      MAX_BUG_REPORT_RECORDING_BYTES,
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES - otherPartBytes,
    ),
  );
  const rate = {
    videoBitsPerSecond: CLOUD_SCREEN_RECORDING_BITS_PER_SECOND,
    headroomBytes: CLOUD_RECORDING_HEADROOM_BYTES,
  };
  return {
    ...rate,
    maxBytes,
    maxMs: screenRecordingAllowedMs(maxBytes, { ...rate, maxMs: MAX_BUG_REPORT_RECORDING_MS }),
  };
}

const NO_SNAPSHOT = { route: '/other', events: [], console: [] } as const;

export function screenshotBlob(screenshot: OkBugReportScreenshot): Blob {
  const [header, data = ''] = screenshot.dataUrl.split(',', 2);
  const type = /^data:([^;,]+)/.exec(header ?? '')?.[1] ?? 'image/png';
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type });
}

export function screenshotBytes(screenshot: OkBugReportScreenshot): number {
  const data = screenshot.dataUrl.slice(screenshot.dataUrl.indexOf(',') + 1);
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function cloudOtherPartBytes(
  draft: Pick<CloudBugReportDraft, 'consent' | 'screenshot' | 'images' | 'recording'>,
): number {
  const images = draft.images.reduce((total, image) => total + image.size, 0);
  const shot =
    draft.consent.screenshot && draft.screenshot !== null ? screenshotBytes(draft.screenshot) : 0;
  const recording =
    draft.consent.screenRecording && draft.recording !== null ? draft.recording.blob.size : 0;
  return images + shot + recording;
}

export function cloudDetailedDiagnosticsRoom(otherBytes: number): number {
  return Math.max(
    0,
    Math.min(
      CLOUD_REPORT_DETAILED_DIAGNOSTICS_BYTES,
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES - otherBytes,
    ),
  );
}

export interface LocalDiagnosticExport {
  readonly format: typeof LOCAL_DIAGNOSTIC_EXPORT_FORMAT;
  readonly entries: readonly unknown[];
}

function parseLocalDiagnosticExport(text: string): LocalDiagnosticExport {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Reflect.get(parsed, 'format') !== LOCAL_DIAGNOSTIC_EXPORT_FORMAT ||
    !Array.isArray(Reflect.get(parsed, 'entries'))
  )
    throw new Error('The on-device recording export is not in the expected format');
  return parsed as LocalDiagnosticExport;
}

export type FittedDetailedDiagnostics =
  | { readonly status: 'included'; readonly part: Blob; readonly content: LocalDiagnosticExport }
  | { readonly status: 'empty' | 'no-room' };

export async function fitDetailedDiagnostics(
  exported: Blob,
  maxBytes: number,
): Promise<FittedDetailedDiagnostics> {
  const parsed = parseLocalDiagnosticExport(await exported.text());
  const { entries } = parsed;
  if (entries.length === 0) return { status: 'empty' };
  if (exported.size <= maxBytes) return { status: 'included', part: exported, content: parsed };
  const encoder = new TextEncoder();
  const fitted = (start: number) => {
    const content = { ...parsed, omittedEntries: start, entries: entries.slice(start) };
    return {
      status: 'included' as const,
      part: new Blob([JSON.stringify(content)], { type: 'application/json' }),
      content,
    };
  };
  let excess = exported.size - maxBytes;
  let start = 0;
  while (start < entries.length && excess > 0) {
    excess -= encoder.encode(JSON.stringify(entries[start])).byteLength + 1;
    start += 1;
  }
  let candidate = fitted(start);
  while (candidate.part.size > maxBytes && start < entries.length) {
    start += 1;
    candidate = fitted(start);
  }
  return start >= entries.length ? { status: 'no-room' } : candidate;
}

function boundedConsole(entries: readonly unknown[]): readonly unknown[] {
  const kept = [...entries];
  const encoder = new TextEncoder();
  while (
    kept.length > 0 &&
    encoder.encode(JSON.stringify({ entries: kept })).byteLength > CLOUD_REPORT_CONSOLE_BYTES
  )
    kept.shift();
  return kept;
}

function scrubbedConsoleEntry(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  const message: unknown = Reflect.get(entry, 'message');
  const stack: unknown = Reflect.get(entry, 'stack');
  return {
    ...entry,
    ...(typeof message === 'string' ? { message: scrubSecrets(message) } : {}),
    ...(typeof stack === 'string' ? { stack: scrubSecrets(stack) } : {}),
  };
}

function cloudReportMetadata(
  draft: CloudBugReportDraft,
  snapshot: { readonly route: string; readonly events: readonly unknown[] },
  now: number,
): CloudReportMetadata {
  const { consent } = draft;
  return {
    note: draft.note.trim(),
    route: snapshot.route,
    events: snapshot.events,
    consent,
    ...(consent.contactEmail && draft.email !== null ? { email: draft.email } : {}),
    ...(consent.documentHistory && draft.document !== null
      ? {
          documentHistory: {
            brainId: draft.document.brainId,
            documentId: draft.document.documentId,
            since: now - DOCUMENT_HISTORY_WINDOW_MS,
            until: now,
          },
        }
      : {}),
  };
}

export function cloudReportMetadataFits(
  draft: CloudBugReportDraft,
  bridge: CloudDiagnosticsBridge | null,
): boolean {
  const metadata = cloudReportMetadata(draft, bridge?.snapshot() ?? NO_SNAPSHOT, Date.now());
  return (
    new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= CLOUD_REPORT_METADATA_BYTES
  );
}

type CapturedDetailedDiagnostics =
  | FittedDetailedDiagnostics
  | { readonly status: 'not-ticked' | 'unreadable' };

function scrubbedStrings(value: unknown): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubbedStrings);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [key, scrubbedStrings(field)]),
  );
}

async function captureDetailedDiagnostics(
  draft: CloudBugReportDraft,
): Promise<CapturedDetailedDiagnostics> {
  if (!draft.consent.detailedDiagnostics || draft.detailedDiagnostics === null)
    return { status: 'not-ticked' };
  try {
    return await fitDetailedDiagnostics(
      await draft.detailedDiagnostics.export(),
      cloudDetailedDiagnosticsRoom(cloudOtherPartBytes(draft)),
    );
  } catch (error) {
    console.warn(
      '[bug-report] the on-device recording could not be read, so the report goes without it:',
      error,
    );
    return { status: 'unreadable' };
  }
}

function downloadedDetailedDiagnostics(detailed: CapturedDetailedDiagnostics): unknown {
  switch (detailed.status) {
    case 'not-ticked':
      return null;
    case 'included':
      return scrubbedStrings(detailed.content);
    case 'empty':
    case 'no-room':
    case 'unreadable':
      return { leftOut: detailed.status };
    default:
      return assertNeverDetailedDiagnostics(detailed);
  }
}

function assertNeverDetailedDiagnostics(detailed: never): never {
  throw new Error(`Unhandled detailed diagnostics capture: ${JSON.stringify(detailed)}`);
}

export async function prepareCloudBugReport(
  draft: CloudBugReportDraft,
  bridge: CloudDiagnosticsBridge | null,
  now: number,
): Promise<PreparedCloudBugReport> {
  const { consent } = draft;
  const snapshot = bridge?.snapshot() ?? NO_SNAPSHOT;
  const metadata = cloudReportMetadata(draft, snapshot, now);
  const consoleEntries = boundedConsole(snapshot.console);
  const shot =
    consent.screenshot && draft.screenshot !== null ? screenshotBlob(draft.screenshot) : null;
  const recording = consent.screenRecording ? draft.recording : null;
  const detailed = await captureDetailedDiagnostics(draft);
  const body = new FormData();
  body.set(CLOUD_REPORT_PARTS.report, JSON.stringify(metadata));
  if (consoleEntries.length > 0)
    body.set(CLOUD_REPORT_PARTS.console, JSON.stringify({ entries: consoleEntries }));
  if (shot !== null) body.set(CLOUD_REPORT_PARTS.screenshot, shot, 'screenshot');
  draft.images.forEach((image, index) => {
    body.append(CLOUD_REPORT_PARTS.images, image, `screenshot-${index + 1}`);
  });
  if (recording !== null)
    body.set(
      CLOUD_REPORT_PARTS.recording,
      new File([recording.blob], bugReportRecordingZipName(recording.contentType), {
        type: recording.contentType,
      }),
    );
  const recordingInput = recording?.input ?? null;
  if (recordingInput !== null)
    body.set(CLOUD_REPORT_PARTS.recordingInput, JSON.stringify(recordingInput));
  const recordingPerformance = recording?.performance ?? null;
  if (recordingPerformance !== null)
    body.set(CLOUD_REPORT_PARTS.recordingPerformance, JSON.stringify(recordingPerformance));
  if (detailed.status === 'included')
    body.set(CLOUD_REPORT_PARTS.detailedDiagnostics, detailed.part, 'detailed-diagnostics');
  return {
    body,
    timeoutMs: recording !== null ? 120_000 : 60_000,
    detailedDiagnostics: detailed.status,
    downloadFile: () => {
      const file = {
        ...metadata,
        console: consoleEntries.map(scrubbedConsoleEntry),
        screenshot: shot === null ? null : { type: shot.type, size: shot.size },
        screenshots: draft.images.map((image) => ({ type: image.type, size: image.size })),
        recording:
          recording === null
            ? null
            : {
                type: recording.contentType,
                size: recording.blob.size,
                startedAt: recording.startedAt,
                durationMs: recording.durationMs,
              },
        recordingInput,
        recordingPerformance,
        detailedDiagnostics: downloadedDetailedDiagnostics(detailed),
      };
      return new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    },
  };
}

export function saveCloudBugReportFile(file: Blob): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'ok-cloud-bug-report.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function sendPreparedCloudBugReport(
  prepared: PreparedCloudBugReport,
  request: typeof fetch,
): Promise<CloudBugReportResult> {
  let response: Response;
  try {
    response = await request(CLOUD_BUG_REPORT_PATH, {
      method: 'POST',
      redirect: 'error',
      body: prepared.body,
      signal: AbortSignal.timeout(prepared.timeoutMs),
    });
  } catch (error) {
    const reason =
      error instanceof DOMException && error.name === 'TimeoutError'
        ? 'timed out'
        : 'could not reach the intake';
    console.warn(`[bug-report] the report ${reason}:`, error);
    return { status: 'failed' };
  }
  if (!response.ok) {
    console.warn(`[bug-report] the intake answered ${response.status}`);
    if (response.status === 429) return { status: 'busy' };
    if (response.status === 413) return { status: 'too-large' };
    if (response.status === 504 && (await answersOutcomeUnknown(response)))
      return { status: 'unconfirmed' };
    return { status: 'failed' };
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    console.warn(
      `[bug-report] the intake answered ${response.status} with a body that is not JSON:`,
      error,
    );
    return { status: 'unconfirmed' };
  }
  const reference =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'reference') : undefined;
  if (typeof reference === 'string') return { status: 'sent', reference };
  console.warn(`[bug-report] the intake answered ${response.status} without a reference`);
  return { status: 'unconfirmed' };
}
