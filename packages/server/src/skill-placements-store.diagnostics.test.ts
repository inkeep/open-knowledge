import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getLocalDir } from './config/paths.ts';
import { installTestLoggers, loggerFactory } from './logger.ts';
import {
  mutateSkillPlacementsStore,
  observeSkillPlacementInputsForScan,
  readSkillPlacementsStore,
} from './skill-placements-store.ts';
import { logsCurrentPath } from './telemetry-file-sink.ts';

const PARSER_MARKER = 'PVT9864';

let fixture: string;
let brain: string;
let sink: string;
let ledger: string;

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'ok-ledger-diagnostics-'));
  brain = join(fixture, 'SYNTHETIC_PRIVATE_PROJECT_PATH');
  sink = join(fixture, 'sink');
  ledger = join(getLocalDir(brain), 'skill-placements.json');
  mkdirSync(dirname(ledger), { recursive: true });
  vi.stubEnv('OK_FILE_LEVEL', 'warn');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'silent');
  loggerFactory.configure({
    pinoConfig: {
      options: { level: 'silent' },
      fileSink: { projectDir: sink, maxBytes: 1_000_000 },
    },
  });
});

afterEach(async () => {
  await loggerFactory.flushAllFileSinks();
  installTestLoggers();
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

function writeMalformedLedger(): void {
  expect(() => JSON.parse(PARSER_MARKER)).toThrow(PARSER_MARKER);
  writeFileSync(ledger, PARSER_MARKER);
}

test.each(['parse', 'read'] as const)(
  'keeps %s failures out of serialized ledger diagnostics',
  async (failure) => {
    if (failure === 'parse') writeMalformedLedger();
    else mkdirSync(ledger);
    expect(readSkillPlacementsStore(brain).skills).toEqual({});
    expect(observeSkillPlacementInputsForScan(brain).kind).toBe(
      failure === 'parse' ? 'unparsable' : 'incomplete',
    );
    await expect(mutateSkillPlacementsStore(brain, () => {})).rejects.toThrow(
      'Refusing to rewrite',
    );
    await loggerFactory.flushAllFileSinks();
    const serialized = readFileSync(logsCurrentPath(sink), 'utf8');
    const records = serialized
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(3);
    if (failure === 'read') expect(records.every((record) => record.code === 'EISDIR')).toBe(true);
    expect(serialized).not.toContain(PARSER_MARKER);
    expect(serialized).not.toContain('SYNTHETIC_PRIVATE_LEDGER_BYTES');
    expect(serialized).not.toContain('SYNTHETIC_PRIVATE_PROJECT_PATH');
    expect(records.every((record) => record.source === 'skill-placement-ledger')).toBe(true);
    expect(records.find((record) => record.msg.startsWith('refusing to rewrite'))).toMatchObject({
      reason: failure === 'parse' ? 'invalid-json' : 'unreadable',
      ...(failure === 'read' ? { code: 'EISDIR' } : {}),
    });
  },
);

test.each([
  { bytes: '[]', reason: 'invalid-ledger' },
  { bytes: '{"schema":2}', reason: 'unsupported-schema' },
  { bytes: '{"schema":"SYNTHETIC_PRIVATE_LEDGER_BYTES"}', reason: 'unsupported-schema' },
])('reports a bounded $reason mutation refusal', async ({ bytes, reason }) => {
  writeFileSync(ledger, bytes);
  await expect(mutateSkillPlacementsStore(brain, () => {})).rejects.toThrow('Refusing to rewrite');
  await loggerFactory.flushAllFileSinks();
  const serialized = readFileSync(logsCurrentPath(sink), 'utf8');
  expect(JSON.parse(serialized.trim())).toMatchObject({ source: 'skill-placement-ledger', reason });
  expect(serialized).not.toContain(PARSER_MARKER);
  expect(serialized).not.toContain('SYNTHETIC_PRIVATE_LEDGER_BYTES');
  expect(serialized).not.toContain('SYNTHETIC_PRIVATE_PROJECT_PATH');
});
