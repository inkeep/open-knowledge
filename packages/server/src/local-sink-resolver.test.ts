import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveLocalSinkConfig } from './local-sink-resolver';
import { REDACTED_SENTINEL, ScrubbingSpanProcessor } from './telemetry-file-sink.ts';

describe('local diagnostics switch', () => {
  let fixtureRoot: string;
  let brainDir: string;
  let home: string;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-local-sink-resolver-'));
    brainDir = join(fixtureRoot, 'project');
    home = join(fixtureRoot, 'home');
    mkdirSync(brainDir);
    mkdirSync(join(brainStateRoot(brainDir, home), '.openknowledge'), { recursive: true });
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function resolve(
    diagnosticsRecord = DEFAULT_DIAGNOSTICS_RECORD,
  ): ReturnType<typeof resolveLocalSinkConfig> {
    return resolveLocalSinkConfig({ projectDir: brainDir, home, diagnosticsRecord });
  }

  it('suppresses both sinks when the startup choice is Off', () => {
    expect(resolve(false)).toBeNull();
  });

  it('does not record for a folder that is not a project, and creates nothing there', () => {
    const plainFolder = join(fixtureRoot, 'plain');
    mkdirSync(plainFolder);
    expect(
      resolveLocalSinkConfig({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        projectDir: plainFolder,
        home,
      }),
    ).toBeNull();
    expect(readdirSync(plainFolder)).toEqual([]);
  });

  it('records for a folder without a .openknowledge folder when it is known to be a project', () => {
    const plainFolder = join(fixtureRoot, 'plain');
    mkdirSync(plainFolder);
    expect(
      resolveLocalSinkConfig({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        projectDir: plainFolder,
        home,
        knownProject: true,
      }),
    ).not.toBeNull();
  });

  it('anchors both the spans and the logs halves on the brain directory and the given home', () => {
    const resolved = resolve();
    if (resolved === null) throw new Error('expected a sink');
    expect(resolved.telemetry.projectDir).toBe(brainDir);
    expect(resolved.telemetry.home).toBe(home);
    expect(resolved.logs.projectDir).toBe(brainDir);
    expect(resolved.logs.home).toBe(home);
  });

  it('redacts credential attributes in recorded spans', () => {
    const resolved = resolve();
    if (resolved === null) throw new Error('expected a sink');
    const proc = new ScrubbingSpanProcessor({
      attributeDenylist: resolved.telemetry.attributeDenylist,
    });
    const span = {
      attributes: {
        'http.request.headers.authorization': 'Bearer secret-token',
        'http.request.headers.cookie': 'session=abc',
        'http.method': 'POST',
      },
      events: [],
      links: [],
    } as unknown as ReadableSpan;
    proc.onEnd(span);
    const attrs = span.attributes as Record<string, unknown>;
    expect(attrs['http.request.headers.authorization']).toBe(REDACTED_SENTINEL);
    expect(attrs['http.request.headers.cookie']).toBe(REDACTED_SENTINEL);
    expect(attrs['http.method']).toBe('POST');
  });

  it.each([
    'authorization',
    'auth.token',
    'auth.bearer',
    'cookie',
    'set-cookie',
    'x-api-key',
    'password',
    'secret',
  ])('redacts the built-in credential attribute %s in recorded spans', (name) => {
    const resolved = resolve();
    if (resolved === null) throw new Error('expected a sink');
    const proc = new ScrubbingSpanProcessor({
      attributeDenylist: resolved.telemetry.attributeDenylist,
    });
    const span = {
      attributes: { [`http.request.headers.${name}`]: 'credential-value' },
      events: [],
      links: [],
    } as unknown as ReadableSpan;
    proc.onEnd(span);
    expect((span.attributes as Record<string, unknown>)[`http.request.headers.${name}`]).toBe(
      REDACTED_SENTINEL,
    );
  });
});
