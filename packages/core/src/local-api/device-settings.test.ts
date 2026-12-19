import { assert, expect, test, vi } from 'vitest';
import * as z from 'zod';
import { defineSetting } from '../settings/entry.ts';
import { getLocalDeviceSettings, updateLocalDeviceSettings } from './device-settings.ts';

vi.mock('../settings/list.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../settings/list.ts')>()),
  DEVICE_SETTINGS: [
    defineSetting({
      name: 'example.enabled',
      per: ['device'],
      schema: z.boolean(),
      default: true,
      description: 'Whether the example is enabled.',
    }),
  ],
}));

test('device changes accept a value or reset for a served name', () => {
  const change = updateLocalDeviceSettings['~orpc'].inputSchemas?.[0];
  assert(change instanceof z.ZodType);
  expect(change.safeParse({ set: { 'example.enabled': false } }).success).toBe(true);
  expect(change.safeParse({ reset: ['example.enabled'] }).success).toBe(true);
  expect(change.safeParse({ set: { 'example.enabled': 'false' } }).success).toBe(false);
  expect(change.safeParse({ reset: ['editor.wordWrap'] }).success).toBe(false);
});

test('reading and changing device settings return the values in effect and any file problem', () => {
  for (const procedure of [getLocalDeviceSettings, updateLocalDeviceSettings]) {
    const answer = procedure['~orpc'].outputSchemas?.[0];
    assert(answer instanceof z.ZodType);
    const settings = {
      'example.enabled': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    };
    expect(answer.safeParse({ settings }).success).toBe(true);
    expect(
      answer.safeParse({
        settings: {
          'example.enabled': {
            value: true,
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: 'settings.yml', message: 'Invalid YAML.', line: null, column: null },
      }).success,
    ).toBe(procedure === getLocalDeviceSettings);
    expect(answer.safeParse({ settings, savedThemesInUse: [] }).success).toBe(false);
    expect(
      answer.safeParse({ settings, cloudUnreachable: { readAt: '2026-01-01T00:00:00Z' } }).success,
    ).toBe(false);
  }
});
