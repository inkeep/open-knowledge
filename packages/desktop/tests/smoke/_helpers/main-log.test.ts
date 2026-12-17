import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import { smokeDesktopProduct } from './app-product';
import { bootLogDirFor } from './launch-readiness';
import {
  attachBackgroundHostLogEvents,
  attachMainLogEvents,
  attachServerLogEvents,
  backgroundHostLogEvents,
  mainLogEventLine,
  mainLogEvents,
  redactedText,
  serverLogEventLine,
  serverLogEvents,
  simulateOfflineSwitchesIn,
} from './main-log';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function homeWithLogs(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-main-log-'));
  homes.push(home);
  const dir = bootLogDirFor(home);
  mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(dir, name), contents);
  return home;
}

function eventLine(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

describe('mainLogEventLine', () => {
  test('keeps the event, its time, numbers, booleans and word-shaped values of the listed fields', () => {
    expect(
      mainLogEventLine(
        eventLine({
          level: 30,
          time: '2026-11-17T04:00:00.000Z',
          subsystem: 'lifecycle',
          event: 'lifecycle.all-windows-closed',
          action: 'quit',
          sessionEnding: false,
          showIcon: false,
          pid: 4242,
          msg: 'every window closed',
        }),
      ),
    ).toBe(
      eventLine({
        level: 30,
        time: '2026-11-17T04:00:00.000Z',
        subsystem: 'lifecycle',
        event: 'lifecycle.all-windows-closed',
        action: 'quit',
        sessionEnding: false,
        showIcon: false,
        pid: 4242,
      }),
    );
  });

  test('keeps the word a question answered with and drops the folder it was asked about', () => {
    expect(
      mainLogEventLine(
        eventLine({
          level: 40,
          time: '2026-11-17T05:32:25.295Z',
          subsystem: 'brain-opening',
          event: 'brain-opening.new-brain-unidentified',
          folder: '/Users/someone/notes',
          answer: 'untied',
        }),
      ),
    ).toBe(
      eventLine({
        level: 40,
        time: '2026-11-17T05:32:25.295Z',
        subsystem: 'brain-opening',
        event: 'brain-opening.new-brain-unidentified',
        answer: 'untied',
      }),
    );
  });

  test('keeps the word-shaped source a renderer event carried beside the renderer-console tag', () => {
    expect(
      mainLogEventLine(
        eventLine({
          event: 'ok-app-update-required',
          eventSource: 'client-outdated',
          source: 'renderer-console',
        }),
      ),
    ).toBe(
      eventLine({
        event: 'ok-app-update-required',
        eventSource: 'client-outdated',
        source: 'renderer-console',
      }),
    );
    expect(
      mainLogEventLine(
        eventLine({ event: 'ok-app-update-required', eventSource: '/Users/someone/notes' }),
      ),
    ).toBe(eventLine({ event: 'ok-app-update-required' }));
  });

  test('drops every other text, so no message, address, path or token value survives', () => {
    const kept = mainLogEventLine(
      eventLine({
        event: 'cloud.request-failed',
        url: 'http://127.0.0.1:9/v1/me?token=abc123',
        capability: 'c2VjcmV0LWNhcGFiaWxpdHk',
        token: '[REDACTED]',
        folder: '/Users/someone/notes',
        status: 'Bearer abc123',
        kind: 'eyJhbGciOiJIUzI1NiJ9',
        msg: 'request to http://127.0.0.1:9 failed',
      }),
    );
    expect(kept).toBe(eventLine({ event: 'cloud.request-failed' }));
  });

  test('keeps a number or a boolean only under a key shaped like a field name', () => {
    expect(
      mainLogEventLine(
        eventLine({
          event: 'documents.counted',
          count: 3,
          '/Users/someone/notes/plan.md': 1,
          'specs/plan': true,
        }),
      ),
    ).toBe(eventLine({ event: 'documents.counted', count: 3 }));
  });

  test('keeps no line without an event, and none that is not a JSON object', () => {
    expect(mainLogEventLine(eventLine({ level: 30, msg: 'no event here' }))).toBeNull();
    expect(mainLogEventLine('Waiting for the debugger to disconnect...')).toBeNull();
    expect(mainLogEventLine('[1, 2]')).toBeNull();
  });
});

describe('mainLogEventLine on a version', () => {
  test('keeps a version-shaped version and drops any other text under that key', () => {
    expect(mainLogEventLine(eventLine({ event: 'desktop.boot', version: '45.2.3' }))).toBe(
      eventLine({ event: 'desktop.boot', version: '45.2.3' }),
    );
    expect(mainLogEventLine(eventLine({ event: 'desktop.boot', version: '0.0.0-unknown' }))).toBe(
      eventLine({ event: 'desktop.boot', version: '0.0.0-unknown' }),
    );
    expect(
      mainLogEventLine(
        eventLine({ event: 'desktop.boot', version: 'built at /Users/someone/app' }),
      ),
    ).toBe(eventLine({ event: 'desktop.boot' }));
  });
});

describe('mainLogEventLine on the cloud subsystem', () => {
  test('keeps a cloud line that names no event, with its message redacted', () => {
    expect(
      mainLogEventLine(
        eventLine({
          level: 40,
          time: '2026-11-17T09:00:00.000Z',
          subsystem: 'cloud',
          msg: 'background host request failed for /Users/someone/.openknowledge-cloud/host.sock',
        }),
      ),
    ).toBe(
      eventLine({
        level: 40,
        time: '2026-11-17T09:00:00.000Z',
        subsystem: 'cloud',
        msg: 'background host request failed for <path>',
      }),
    );
  });

  test('keeps a cloud event line’s message beside its event', () => {
    expect(
      mainLogEventLine(
        eventLine({
          subsystem: 'cloud',
          event: 'cloud.host.adopted',
          msg: 'adopted the running host',
        }),
      ),
    ).toBe(
      eventLine({
        subsystem: 'cloud',
        event: 'cloud.host.adopted',
        msg: 'adopted the running host',
      }),
    );
  });

  test('still drops a line of any other subsystem that names no event', () => {
    expect(
      mainLogEventLine(eventLine({ subsystem: 'lifecycle', msg: 'every window closed' })),
    ).toBeNull();
    expect(mainLogEventLine(eventLine({ msg: 'no subsystem at all' }))).toBeNull();
  });
});

describe('mainLogEvents', () => {
  test('answers nothing for a home whose app never wrote a log', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-main-log-'));
    homes.push(home);
    expect(mainLogEvents(home)).toBeNull();
  });

  test('keeps the event lines of the main logs in name order and leaves other logs out', () => {
    const home = homeWithLogs({
      'desktop.2.log': `${eventLine({ event: 'second' })}\n`,
      'desktop.1.log': `${eventLine({ event: 'first' })}\nnot json\n`,
      'server-a.jsonl': `${eventLine({ event: 'not-main' })}\n`,
    });
    const events = mainLogEvents(home);
    expect(events?.body).toBe(
      `${eventLine({ event: 'first' })}\n${eventLine({ event: 'second' })}\n`,
    );
    expect(events?.keptBytes).toBe(events?.totalBytes);
  });

  test('keeps only the last event lines up to the limit, starting at a whole line', () => {
    const lines = Array.from({ length: 40 }, (_, n) => eventLine({ event: `step`, n }));
    const home = homeWithLogs({ 'desktop.1.log': `${lines.join('\n')}\n` });
    const events = mainLogEvents(home, 64);
    expect(events?.keptBytes).toBeLessThanOrEqual(64);
    expect(events?.body.startsWith('{"event":"step"')).toBe(true);
    expect(events?.body.endsWith(`${eventLine({ event: 'step', n: 39 })}\n`)).toBe(true);
    expect(events?.totalBytes).toBeGreaterThan(64);
  });
});

describe('attachMainLogEvents', () => {
  test('attaches the event lines of each home that has a main log, naming how much it kept', async () => {
    const attached: { name: string; body: string }[] = [];
    const withLog = homeWithLogs({
      'desktop.1.log': `${eventLine({ event: 'lifecycle.all-windows-closed', action: 'stay' })}\n`,
    });
    const without = mkdtempSync(join(tmpdir(), 'ok-main-log-'));
    homes.push(without);
    await attachMainLogEvents(
      {
        attach: async (name, options) => {
          attached.push({ name, body: String(options?.body ?? '') });
        },
      },
      [without, withLog],
    );
    expect(attached.map((entry) => entry.name)).toEqual(['main-log-events-1']);
    expect(attached[0]?.body).toContain('all ');
    expect(attached[0]?.body).toContain('"action":"stay"');
  });
});

const BRAIN_KEY = 'a'.repeat(64);
const OTHER_BRAIN_KEY = 'b'.repeat(64);

function homeWithServerLogs(files: Record<string, Record<string, string>>): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-server-log-'));
  homes.push(home);
  for (const [key, logs] of Object.entries(files)) {
    const dir = join(bootLogDirFor(home), 'brains', key);
    mkdirSync(dir, { recursive: true });
    for (const [name, contents] of Object.entries(logs)) writeFileSync(join(dir, name), contents);
  }
  return home;
}

describe('redactedText', () => {
  test('keeps plain words and replaces addresses, emails, paths and long runs', () => {
    expect(
      redactedText(
        'sync resolved for http://127.0.0.1:50319/v1/brains/local?token=abc after someone@example.com opened /Users/someone/notes/plan.md and C:\\Users\\someone\\notes with key ZXhhbXBsZS1zZWNyZXQtdmFsdWUtMTIzNDU2Nzg5',
      ),
    ).toBe('sync resolved for <address> after <email> opened <path> and <path> with key <long>');
  });

  test('cuts a long text at the limit and marks the cut', () => {
    expect(redactedText('word '.repeat(80), 20)).toBe('word word word word …');
  });
});

describe('serverLogEventLine', () => {
  test('keeps the event, the logger name, word fields and a redacted message, and drops other text', () => {
    expect(
      serverLogEventLine(
        eventLine({
          level: 40,
          time: '2026-11-17T06:52:23.804Z',
          name: 'collab',
          event: 'collab.connection-refused',
          status: 'refused',
          documentPath: 'notes/plan',
          projectDir: '/Users/someone/notes',
          msg: 'refused the connection from /Users/someone/notes for ZXhhbXBsZS1zZWNyZXQtdmFsdWUtMTIzNDU2Nzg5',
        }),
      ),
    ).toBe(
      eventLine({
        level: 40,
        time: '2026-11-17T06:52:23.804Z',
        event: 'collab.connection-refused',
        status: 'refused',
        name: 'collab',
        msg: 'refused the connection from <path> for <long>',
      }),
    );
  });

  test('keeps a line that has a message but no event, and none that has neither', () => {
    expect(serverLogEventLine(eventLine({ level: 30, msg: 'listening' }))).toBe(
      eventLine({ level: 30, msg: 'listening' }),
    );
    expect(serverLogEventLine(eventLine({ level: 30, port: 4000 }))).toBeNull();
    expect(serverLogEventLine('not json')).toBeNull();
  });
});

describe('serverLogEvents', () => {
  test('reads each brain log folder under the home, previous log before current, and skips other folders', () => {
    const home = homeWithServerLogs({
      [BRAIN_KEY]: {
        'server-current.jsonl': `${eventLine({ event: 'second' })}\n`,
        'server-prev.jsonl': `${eventLine({ event: 'first' })}\nnot json\n`,
        'other.jsonl': `${eventLine({ event: 'not-a-server-log' })}\n`,
      },
      'not-a-brain-key': { 'server-current.jsonl': `${eventLine({ event: 'ignored' })}\n` },
    });
    expect(serverLogEvents(home)).toEqual([
      {
        brainLogs: BRAIN_KEY.slice(0, 12),
        totalBytes: expect.any(Number),
        keptBytes: expect.any(Number),
        body: `${eventLine({ event: 'first' })}\n${eventLine({ event: 'second' })}\n`,
      },
    ]);
  });

  test('answers nothing for a home with no brain logs', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-server-log-'));
    homes.push(home);
    expect(serverLogEvents(home)).toEqual([]);
  });
});

describe('attachServerLogEvents', () => {
  test('attaches one entry per brain log folder that kept a line, per home', async () => {
    const attached: { name: string; body: string }[] = [];
    const home = homeWithServerLogs({
      [BRAIN_KEY]: { 'server-current.jsonl': `${eventLine({ event: 'sync.resolved' })}\n` },
      [OTHER_BRAIN_KEY]: { 'server-current.jsonl': 'no lines worth keeping\n' },
    });
    await attachServerLogEvents(
      {
        attach: async (name, options) => {
          attached.push({ name, body: String(options?.body ?? '') });
        },
      },
      [home],
    );
    expect(attached.map((entry) => entry.name)).toEqual(['server-log-events-0-0']);
    expect(attached[0]?.body).toContain(`key beginning ${BRAIN_KEY.slice(0, 12)}`);
    expect(attached[0]?.body).toContain('"event":"sync.resolved"');
  });
});

function homeWithBackgroundHostLog(contents: string): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-host-log-'));
  homes.push(home);
  const { logPath } = backgroundHostPaths(smokeDesktopProduct(), home);
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, contents);
  return home;
}

describe('backgroundHostLogEvents', () => {
  test("keeps the background process's lines cut down like the server logs, with no address, path or error object", () => {
    const home = homeWithBackgroundHostLog(
      [
        eventLine({
          level: 30,
          time: '2026-11-17T06:08:25.512Z',
          name: 'cloud-auth',
          msg: 'cloud credential store is running in test seed mode; credentials are memory-only',
        }),
        eventLine({
          level: 40,
          time: '2026-11-17T06:08:26.101Z',
          name: 'front-door',
          msg: 'signed-in read failed for https://cloud.example.test/v1/me',
          socketPath: '/Users/someone/.openknowledge-cloud/run/host.sock',
          err: {
            type: 'Error',
            message: 'denied',
            stack: 'Error: denied\n    at /Users/someone/x.js:1:1',
          },
        }),
        'not json',
      ].join('\n'),
    );
    expect(backgroundHostLogEvents(home)).toEqual({
      totalBytes: expect.any(Number),
      keptBytes: expect.any(Number),
      body: `${eventLine({
        level: 30,
        time: '2026-11-17T06:08:25.512Z',
        name: 'cloud-auth',
        msg: 'cloud credential store is running in test seed mode; credentials are memory-only',
      })}\n${eventLine({
        level: 40,
        time: '2026-11-17T06:08:26.101Z',
        name: 'front-door',
        msg: 'signed-in read failed for <address>',
      })}\n`,
    });
  });

  test('answers nothing for a home where the background process wrote no log', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-host-log-'));
    homes.push(home);
    expect(backgroundHostLogEvents(home)).toBeNull();
  });
});

describe('attachBackgroundHostLogEvents', () => {
  test('attaches one entry per home whose background process left a log', async () => {
    const attached: { name: string; body: string }[] = [];
    const logged = homeWithBackgroundHostLog(`${eventLine({ level: 30, msg: 'listening' })}\n`);
    const silent = mkdtempSync(join(tmpdir(), 'ok-host-log-'));
    homes.push(silent);
    await attachBackgroundHostLogEvents(
      {
        attach: async (name, options) => {
          attached.push({ name, body: String(options?.body ?? '') });
        },
      },
      [silent, logged],
    );
    expect(attached.map((entry) => entry.name)).toEqual(['background-host-log-events-1']);
    expect(attached[0]?.body).toContain("of the event lines of the background process's log");
    expect(attached[0]?.body).toContain('"msg":"listening"');
  });

  test('goes on to the next home when one home cannot be read', async () => {
    const attached: string[] = [];
    const unreadable = mkdtempSync(join(tmpdir(), 'ok-host-log-'));
    homes.push(unreadable);
    mkdirSync(backgroundHostPaths(smokeDesktopProduct(), unreadable).logPath, { recursive: true });
    const logged = homeWithBackgroundHostLog(`${eventLine({ level: 30, msg: 'listening' })}\n`);
    await expect(
      attachBackgroundHostLogEvents(
        {
          attach: async (name) => {
            attached.push(name);
          },
        },
        [unreadable, logged],
      ),
    ).resolves.toBeUndefined();
    expect(attached).toEqual(['background-host-log-events-1']);
  });
});

describe('simulateOfflineSwitchesIn', () => {
  test('reads each Simulate Offline switch the background process made, in order, and nothing else', () => {
    const log = [
      JSON.stringify({
        level: 30,
        event: 'local-endpoint.simulated-offline',
        enabled: true,
        msg: 'on',
      }),
      JSON.stringify({
        level: 30,
        event: 'local-endpoint.relay-closed',
        failure: 'simulated-offline',
      }),
      JSON.stringify({
        level: 30,
        event: 'local-endpoint.held-back',
        of: 'local-endpoint.simulated-offline',
        enabled: true,
        count: 2,
      }),
      'not a log line',
      JSON.stringify({
        level: 30,
        event: 'local-endpoint.simulated-offline',
        enabled: false,
        msg: 'off',
      }),
    ].join('\n');
    expect(simulateOfflineSwitchesIn(log)).toEqual([true, false]);
    expect(simulateOfflineSwitchesIn('')).toEqual([]);
  });
});
