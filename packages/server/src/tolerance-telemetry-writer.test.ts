import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { emitToleranceFire } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import {
  initToleranceTelemetryWriter,
  isToleranceTelemetryEnabled,
  teardownToleranceTelemetryWriter,
} from './tolerance-telemetry-writer.ts';

let tmpBrainDir: string;

beforeEach(() => {
  tmpBrainDir = resolve(tmpdir(), `ok-telemetry-test-${randomUUID()}`);
  mkdirSync(tmpBrainDir, { recursive: true });
  delete process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY;
});

afterEach(async () => {
  await teardownToleranceTelemetryWriter();
  try {
    rmSync(tmpBrainDir, { recursive: true, force: true });
  } catch {}
});

describe('isToleranceTelemetryEnabled', () => {
  test('returns false by default', () => {
    expect(isToleranceTelemetryEnabled({})).toBe(false);
  });

  test('returns true when OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY=1', () => {
    expect(isToleranceTelemetryEnabled({ OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY: '1' })).toBe(
      true,
    );
  });

  test('returns false for other values', () => {
    expect(isToleranceTelemetryEnabled({ OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY: '0' })).toBe(
      false,
    );
    expect(isToleranceTelemetryEnabled({ OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY: 'true' })).toBe(
      false,
    );
  });
});

describe('initToleranceTelemetryWriter', () => {
  test('does nothing when flag is OFF', () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '0';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['crlf'], 'a\r\n', 'a\n', 'test-doc');

    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    expect(existsSync(logPath)).toBe(false);
  });

  test('writes JSONL when flag is ON', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['crlf'], 'a\r\n', 'a\n', 'notes/meeting');

    await teardownToleranceTelemetryWriter();
    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    expect(existsSync(logPath)).toBe(true);

    const content = readFileSync(logPath, 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0] ?? '');
    expect(record.event).toBe('bridge-tolerance-fire');
    expect(record.class).toBe('crlf');
    expect(record.document).toBe('notes/meeting');
    expect(record.codeUnitPosition).toBe(1);
    expect(record.severity).toBe('parser-caused');
    expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('appends multiple fires to same file', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['crlf'], 'a\r\n', 'a\n', 'doc-1');
    emitToleranceFire(['bom'], '﻿hello', 'hello', 'doc-2');

    await teardownToleranceTelemetryWriter();
    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '').class).toBe('crlf');
    expect(JSON.parse(lines[1] ?? '').class).toBe('bom');
  });

  test('multi-class fire produces one line per class', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['bom', 'crlf', 'trailing-whitespace'], '﻿a   \r\n', 'a\n', 'doc');

    await teardownToleranceTelemetryWriter();
    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(3);

    const classes = lines.map((l) => JSON.parse(l).class);
    expect(classes).toEqual(['bom', 'crlf', 'trailing-whitespace']);
  });

  test('null document name serializes as null', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['trailing-newline'], 'hello\n', 'hello', undefined);

    await teardownToleranceTelemetryWriter();
    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    const record = JSON.parse(readFileSync(logPath, 'utf-8').trim());
    expect(record.document).toBeNull();
  });

  test('append-failure warning re-arms after teardown (per-boot warn budget)', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    mkdirSync(logPath, { recursive: true });

    const warnSpy = vi.spyOn(getLogger('tolerance-telemetry'), 'warn');
    try {
      initToleranceTelemetryWriter(tmpBrainDir);
      emitToleranceFire(['crlf'], 'a\r\n', 'a\n', 'doc');
      await teardownToleranceTelemetryWriter();
      expect(warnSpy.mock.calls.length).toBe(1);

      initToleranceTelemetryWriter(tmpBrainDir);
      emitToleranceFire(['crlf'], 'b\r\n', 'b\n', 'doc');
      await teardownToleranceTelemetryWriter();
      expect(warnSpy.mock.calls.length).toBe(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('teardown stops further writes', async () => {
    process.env.OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY = '1';
    initToleranceTelemetryWriter(tmpBrainDir);

    emitToleranceFire(['crlf'], 'a\r', 'a', 'doc');
    await teardownToleranceTelemetryWriter();
    emitToleranceFire(['crlf'], 'b\r', 'b', 'doc');

    const logPath = resolve(tmpBrainDir, '.openknowledge', 'local', 'tolerance-telemetry.jsonl');
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
  });
});
