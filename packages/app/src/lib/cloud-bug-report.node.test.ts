import {
  type BugReportConsent,
  bugReportConsent,
  CLOUD_REPORT_MULTIPART_BYTES,
  CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES,
  type CloudDiagnosticsBridge,
} from '@inkeep/openknowledge-core/bug-report-consent';
import type { ScreenRecording } from '@inkeep/openknowledge-core/bug-report-recorder';
import type { RecordingInputLog } from '@inkeep/openknowledge-core/recording-input-log';
import type { RecordingPerformance } from '@inkeep/openknowledge-core/recording-performance';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  CLOUD_APP_REPORT_OVERHEAD_BYTES,
  type CloudBugReportDraft,
  cloudRecordingLimits,
  fitDetailedDiagnostics,
  prepareCloudBugReport,
  sendPreparedCloudBugReport,
} from './cloud-bug-report';

const NO_CONSENT: BugReportConsent = bugReportConsent([], {});
const DETAILED: BugReportConsent = bugReportConsent(['detailedDiagnostics'], {
  detailedDiagnostics: true,
});

const DRAFT: CloudBugReportDraft = {
  note: 'Synthetic note',
  consent: NO_CONSENT,
  screenshot: null,
  images: [],
  recording: null,
  email: null,
  document: null,
  detailedDiagnostics: null,
};

function exported(entries: readonly unknown[]): Blob {
  return new Blob(
    [JSON.stringify({ format: 'openknowledge-local-diagnostics', version: 1, entries })],
    { type: 'application/json' },
  );
}

function logEntries(count: number, size = 80): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    at: 1_000 + index,
    kind: 'log',
    level: 'info',
    message: `entry ${index} ${'x'.repeat(size)}`,
  }));
}

const TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';

const BRIDGE: CloudDiagnosticsBridge = {
  snapshot: () => ({
    route: '/project',
    events: [],
    console: [
      { level: 'error', at: 1, message: `fetch failed with ${TOKEN}`, stack: `at ${TOKEN}` },
    ],
  }),
  capture: async () => null,
};

async function send(request: typeof fetch) {
  return sendPreparedCloudBugReport(await prepareCloudBugReport(DRAFT, BRIDGE, 5_000), request);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sending a Cloud bug report', () => {
  test('a rejected request is logged with its status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await send(async () => Response.json({ code: 'bad_request' }, { status: 400 }));

    expect(result).toEqual({ status: 'failed' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('400'));
  });

  test('a report the intake refuses as too large says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await send(async () => Response.json({}, { status: 413 }))).toEqual({
      status: 'too-large',
    });
  });

  test('an answer without a reference is logged and left unconfirmed, not sent and not retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await send(async () => Response.json({}));

    expect(result).toEqual({ status: 'unconfirmed' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without a reference'));
  });

  test('an answer whose body is not JSON is logged with its status and left unconfirmed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await send(async () => new Response('<html>gateway</html>', { status: 200 }));

    expect(result).toEqual({ status: 'unconfirmed' });
    expect(warn.mock.calls[0]?.[0]).toContain('200');
    expect(warn.mock.calls[0]?.[0]).toContain('not JSON');
  });

  test('an answer that the report may already be filed is unconfirmed, not failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(
      await send(async () => Response.json({ code: 'report_outcome_unknown' }, { status: 504 })),
    ).toEqual({ status: 'unconfirmed' });
  });

  test.each([
    ['without a body', () => new Response(null, { status: 504 })],
    [
      'with the gateway envelope of a write whose outcome is unknown',
      () =>
        Response.json(
          { code: 'GATEWAY_TIMEOUT', data: { reason: 'write_outcome_unknown' } },
          { status: 504 },
        ),
    ],
  ])(
    'a gateway timeout %s, which the report route never sends once it may have filed, is a failure that can be retried',
    async (_name, answer) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(await send(async () => answer())).toEqual({ status: 'failed' });
    },
  );

  test('an answer that the intake refused the report is a failure that can be retried', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(
      await send(async () => Response.json({ code: 'report_failed' }, { status: 502 })),
    ).toEqual({ status: 'failed' });
  });

  test('a request that never reaches the intake fails and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await send(async () => {
      throw new TypeError('Failed to fetch');
    });

    expect(result).toEqual({ status: 'failed' });
    expect(warn.mock.calls[0]?.[0]).not.toContain('timed out');
    expect(warn.mock.calls[0]?.[1]).toBeInstanceOf(TypeError);
  });

  test('a request that runs out of time fails and says it timed out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await send(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });

    expect(result).toEqual({ status: 'failed' });
    expect(warn.mock.calls[0]?.[0]).toContain('timed out');
  });
});

describe('the Cloud report download', () => {
  test('scrubs known secrets from console text the way the intake does', async () => {
    const prepared = await prepareCloudBugReport(DRAFT, BRIDGE, 5_000);
    const text = await prepared.downloadFile().text();

    expect(text).toContain('fetch failed with');
    expect(text).not.toContain(TOKEN);
  });
});

describe('the input log of a screen recording in a Cloud report', () => {
  const INPUT: RecordingInputLog = {
    format: 'ok-recording-input/1',
    startedAt: 1_795_251_600_000,
    omittedEntries: 0,
    entries: [
      { at: 400, kind: 'typed', count: 12, until: 1_900 },
      { at: 2_100, kind: 'key', key: 'Meta+v' },
      { at: 2_100, kind: 'command', command: 'paste' },
    ],
  };
  const RECORDED: ScreenRecording = {
    blob: new Blob([new Uint8Array(64)], { type: 'video/webm' }),
    contentType: 'video/webm',
    startedAt: INPUT.startedAt,
    durationMs: 5_000,
    endReason: 'stopped',
    input: INPUT,
    performance: null,
  };
  const RECORDING_CONSENT = bugReportConsent(['screenRecording'], { screenRecording: true });

  test('goes beside the recording, and in the download', async () => {
    const prepared = await prepareCloudBugReport(
      { ...DRAFT, consent: RECORDING_CONSENT, recording: RECORDED },
      BRIDGE,
      5_000,
    );

    expect(prepared.body.get('recording')).toBeInstanceOf(File);
    const part = prepared.body.get('recordingInput');
    expect(typeof part).toBe('string');
    expect(JSON.parse(String(part))).toEqual(INPUT);
    const downloaded = JSON.parse(await prepared.downloadFile().text());
    expect(downloaded.recording).toMatchObject({ startedAt: INPUT.startedAt, durationMs: 5_000 });
    expect(downloaded.recordingInput).toEqual(INPUT);
  });

  test.each([
    ['the recording is not sent', NO_CONSENT, RECORDED],
    ['the recording kept no input log', RECORDING_CONSENT, { ...RECORDED, input: null }],
  ])('stays out when %s', async (_label, consent, recording) => {
    const prepared = await prepareCloudBugReport({ ...DRAFT, consent, recording }, BRIDGE, 5_000);

    expect(prepared.body.has('recordingInput')).toBe(false);
    expect(JSON.parse(await prepared.downloadFile().text()).recordingInput).toBeNull();
  });
});

describe('the performance timing of a screen recording in a Cloud report', () => {
  const TIMING: RecordingPerformance = {
    format: 'ok-recording-performance/1',
    startedAt: 1_795_251_600_000,
    animationFrames: { runs: [{ at: 16, intervals: [16.7, 50.1] }], omitted: 0 },
    longAnimationFrames: { measured: true, entries: [], omitted: 0 },
    profiler: 'blocked',
    profile: null,
  };
  const RECORDED: ScreenRecording = {
    blob: new Blob([new Uint8Array(64)], { type: 'video/webm' }),
    contentType: 'video/webm',
    startedAt: TIMING.startedAt,
    durationMs: 5_000,
    endReason: 'stopped',
    input: null,
    performance: TIMING,
  };
  const RECORDING_CONSENT = bugReportConsent(['screenRecording'], { screenRecording: true });

  test('goes beside the recording, and in the download', async () => {
    const prepared = await prepareCloudBugReport(
      { ...DRAFT, consent: RECORDING_CONSENT, recording: RECORDED },
      BRIDGE,
      5_000,
    );

    expect(JSON.parse(String(prepared.body.get('recordingPerformance')))).toEqual(TIMING);
    expect(JSON.parse(await prepared.downloadFile().text()).recordingPerformance).toEqual(TIMING);
  });

  test.each([
    ['the recording is not sent', NO_CONSENT, RECORDED],
    ['the recording timed nothing', RECORDING_CONSENT, { ...RECORDED, performance: null }],
  ])('stays out when %s', async (_label, consent, recording) => {
    const prepared = await prepareCloudBugReport({ ...DRAFT, consent, recording }, BRIDGE, 5_000);

    expect(prepared.body.has('recordingPerformance')).toBe(false);
    expect(JSON.parse(await prepared.downloadFile().text()).recordingPerformance).toBeNull();
  });

  test('the longest recording the app allows still fits the request beside timing at its cap', async () => {
    const script = {
      at: 0,
      duration: 0,
      invokerType: 'user-callback',
      source: '',
      forcedStyleAndLayout: 0,
      pause: 0,
    };
    const withSource = (source: string): RecordingPerformance => ({
      ...TIMING,
      longAnimationFrames: {
        measured: true,
        entries: [{ at: 0, duration: 0, blocking: 0, scripts: [{ ...script, source }] }],
        omitted: 0,
      },
    });
    const unpadded = new TextEncoder().encode(JSON.stringify(withSource(''))).byteLength;
    const atCap = withSource('x'.repeat(CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES - unpadded));
    const recording: ScreenRecording = {
      ...RECORDED,
      blob: new Blob([new Uint8Array(cloudRecordingLimits(0).maxBytes)], { type: 'video/webm' }),
      performance: atCap,
    };

    const prepared = await prepareCloudBugReport(
      { ...DRAFT, consent: RECORDING_CONSENT, recording },
      BRIDGE,
      5_000,
    );

    expect(String(prepared.body.get('recordingPerformance')).length).toBe(
      CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES,
    );
    const sent = (await new Response(prepared.body).arrayBuffer()).byteLength;
    expect(sent).toBeLessThanOrEqual(CLOUD_REPORT_MULTIPART_BYTES);
  });
});

describe('detailed diagnostics in a Cloud report', () => {
  test('a recording that fits is sent as it was exported', async () => {
    const blob = exported(logEntries(3));

    const fitted = await fitDetailedDiagnostics(blob, blob.size);

    expect(fitted.status).toBe('included');
    expect(fitted.status === 'included' && (await fitted.part.text())).toBe(await blob.text());
  });

  test('a recording over the room left keeps its newest entries and says how many it left out', async () => {
    const blob = exported(logEntries(100));
    const room = Math.floor(blob.size / 2);

    const fitted = await fitDetailedDiagnostics(blob, room);

    if (fitted.status !== 'included') throw new Error(`nothing fitted: ${fitted.status}`);
    expect(fitted.part.size).toBeLessThanOrEqual(room);
    const body = JSON.parse(await fitted.part.text());
    expect(body.format).toBe('openknowledge-local-diagnostics');
    expect(body.omittedEntries + body.entries.length).toBe(100);
    expect(body.entries.at(-1).message).toMatch(/^entry 99 /);
    expect(body.entries[0].message).toMatch(new RegExp(`^entry ${body.omittedEntries} `));
  });

  test('an empty recording, or one with no room at all, adds nothing and says which', async () => {
    expect(await fitDetailedDiagnostics(exported([]), 1_000_000)).toEqual({ status: 'empty' });
    expect(await fitDetailedDiagnostics(exported(logEntries(5)), 10)).toEqual({
      status: 'no-room',
    });
  });

  test('an export in another format is refused rather than read as empty', async () => {
    await expect(
      fitDetailedDiagnostics(new Blob([JSON.stringify({ entries: [] })]), 1_000),
    ).rejects.toThrow(/expected format/);
  });

  test('the recording rides the report only when detailed diagnostics is ticked', async () => {
    const source = { export: async () => exported(logEntries(2)) };
    const ticked = await prepareCloudBugReport(
      { ...DRAFT, consent: DETAILED, detailedDiagnostics: source },
      BRIDGE,
      5_000,
    );
    const unticked = await prepareCloudBugReport(
      { ...DRAFT, detailedDiagnostics: source },
      BRIDGE,
      5_000,
    );

    const part = ticked.body.get('detailedDiagnostics');
    expect(part).toBeInstanceOf(File);
    expect((part as File).type).toBe('application/json');
    expect(JSON.parse(await (part as File).text()).entries).toHaveLength(2);
    expect(ticked.detailedDiagnostics).toBe('included');
    expect(unticked.body.has('detailedDiagnostics')).toBe(false);
    expect(unticked.detailedDiagnostics).toBe('not-ticked');
    expect(JSON.parse(await unticked.downloadFile().text()).detailedDiagnostics).toBeNull();
  });

  test('images and a screen recording shrink the room the recording is fitted into', async () => {
    const images = [new File([new Uint8Array(1_500_000)], 'a.png', { type: 'image/png' })];
    const recording = {
      blob: new Blob([new Uint8Array(1_500_000)], { type: 'video/webm' }),
      contentType: 'video/webm' as const,
      startedAt: 1_000,
      durationMs: 1_000,
      endReason: 'stopped' as const,
      input: null,
      performance: null,
    };
    const prepared = await prepareCloudBugReport(
      {
        ...DRAFT,
        consent: bugReportConsent(['detailedDiagnostics', 'screenRecording'], {
          detailedDiagnostics: true,
          screenRecording: true,
        }),
        images,
        recording,
        detailedDiagnostics: { export: async () => exported(logEntries(2_000, 900)) },
      },
      BRIDGE,
      5_000,
    );

    const part = prepared.body.get('detailedDiagnostics') as File;
    const room = CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES - 3_000_000;
    expect(part.size).toBeLessThanOrEqual(room);
    expect(JSON.parse(await part.text()).omittedEntries).toBeGreaterThan(0);
  });

  test('the download carries the same recording entries the report sent, scrubbed, and no more', async () => {
    const entries = logEntries(2_000, 900);
    entries.push({ at: 9_999, kind: 'log', level: 'warn', message: `token ${TOKEN}` });
    const prepared = await prepareCloudBugReport(
      {
        ...DRAFT,
        consent: DETAILED,
        images: [new File([new Uint8Array(3_000_000)], 'a.png', { type: 'image/png' })],
        detailedDiagnostics: { export: async () => exported(entries) },
      },
      BRIDGE,
      5_000,
    );

    const sent = JSON.parse(await (prepared.body.get('detailedDiagnostics') as File).text());
    const downloaded = JSON.parse(await prepared.downloadFile().text()).detailedDiagnostics;
    expect(sent.omittedEntries).toBeGreaterThan(0);
    expect(downloaded.omittedEntries).toBe(sent.omittedEntries);
    expect(downloaded.entries).toHaveLength(sent.entries.length);
    expect(downloaded.entries.at(-1).message).toMatch(/^token \[REDACTED/);
    expect(JSON.stringify(downloaded)).not.toContain(TOKEN);
  });

  test('a recording that cannot be read leaves only that part out of the report', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prepared = await prepareCloudBugReport(
      {
        ...DRAFT,
        consent: DETAILED,
        detailedDiagnostics: {
          export: async () => {
            throw new DOMException('Blocked', 'UnknownError');
          },
        },
      },
      BRIDGE,
      5_000,
    );

    expect(prepared.body.has('detailedDiagnostics')).toBe(false);
    expect(prepared.body.has('report')).toBe(true);
    expect(prepared.detailedDiagnostics).toBe('unreadable');
    expect(JSON.parse(await prepared.downloadFile().text()).detailedDiagnostics).toEqual({
      leftOut: 'unreadable',
    });
    expect(warn.mock.calls[0]?.[0]).toContain('could not be read');
  });

  test('a ticked recording with nothing in it is left out and the report says why', async () => {
    const prepared = await prepareCloudBugReport(
      { ...DRAFT, consent: DETAILED, detailedDiagnostics: { export: async () => exported([]) } },
      BRIDGE,
      5_000,
    );

    expect(prepared.body.has('detailedDiagnostics')).toBe(false);
    expect(prepared.detailedDiagnostics).toBe('empty');
  });
});
