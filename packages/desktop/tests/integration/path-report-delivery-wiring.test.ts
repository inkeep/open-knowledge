import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const indexTsPath = resolve(fileURLToPath(new URL('../../src/main/index.ts', import.meta.url)));
const src = readFileSync(indexTsPath, 'utf-8').replaceAll('\r\n', '\n');
const body = src.match(/function dispatchStartupReclaimToastWhenReady\([\s\S]*?\n\}\n/)?.[0] ?? '';

describe('startup PATH report wiring (bypass-pin)', () => {
  test('the startup toast records its PATH failure set through pathReportOnDelivery', () => {
    expect(body, 'dispatchStartupReclaimToastWhenReady() was not found in index.ts.').not.toBe('');
    expect(
      /const onDelivered = pathReportOnDelivery\(\{[\s\S]*?result: path,[\s\S]*?\}\);/.test(body),
      'the startup toast no longer builds its delivery callback from the startup PATH result.',
    ).toBe(true);
  });

  test('every startup toast dispatch hands over the delivery callback', () => {
    const dispatches = body.match(/dispatchToastWhenReady\(/g) ?? [];
    const handed = body.match(/,\s*onDelivered,\s*\);/g) ?? [];
    expect(dispatches.length).toBeGreaterThan(0);
    expect(handed.length, 'a startup toast dispatch drops onDelivered.').toBe(dispatches.length);
  });
});
