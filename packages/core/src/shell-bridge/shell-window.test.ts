import { describe, expect, test } from 'vitest';
import { LocalEndpointReadSchema, ShellWindowRequestSchema } from './shell-window.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ACCOUNT = { server: 'https://app.example', accountId: 'usr_k3v9x2m4q8w1' };
const WORKSPACE = { host: 'cloud', account: ACCOUNT, workspaceId: 'wsp_1' };

describe('the window report', () => {
  test.each([
    { view: { kind: 'home', place: { host: 'device' } }, toasts: null },
    { view: { kind: 'home', place: WORKSPACE }, toasts: WORKSPACE },
    {
      view: { kind: 'brain', brain: { host: 'device', brainId: BRAIN_ID }, name: 'Notes' },
      toasts: null,
    },
    {
      view: { kind: 'brain', brain: { ...WORKSPACE, brainId: BRAIN_ID }, name: null },
      toasts: WORKSPACE,
    },
    {
      view: {
        kind: 'signed-out-cloud-brain',
        brain: { host: 'cloud', server: ACCOUNT.server, brainId: BRAIN_ID },
      },
      toasts: null,
    },
    { view: { kind: 'other', place: null }, toasts: null },
  ])('admits a window on $view.kind', (report) => {
    expect(ShellWindowRequestSchema.safeParse({ kind: 'report', ...report }).success).toBe(true);
  });

  test('a Cloud brain is reported with the account and workspace it is shown under, or as signed out', () => {
    expect(
      ShellWindowRequestSchema.safeParse({
        kind: 'report',
        view: {
          kind: 'brain',
          brain: { host: 'cloud', server: ACCOUNT.server, brainId: BRAIN_ID },
          name: 'Plans',
        },
        toasts: null,
      }).success,
    ).toBe(false);
  });

  test('a report names one view, and nothing beside it', () => {
    expect(
      ShellWindowRequestSchema.safeParse({
        kind: 'report',
        view: {
          kind: 'home',
          place: { host: 'device' },
          brain: { host: 'device', brainId: BRAIN_ID },
        },
        toasts: null,
      }).success,
    ).toBe(false);
  });
});

describe('the local endpoint’s value', () => {
  test('carries the origin and the capability, and never the certificate’s fingerprint', () => {
    const endpoint = {
      origin: 'https://127.0.0.1:50443',
      capability: 'a'.repeat(43),
      offersStartAtLogin: true,
    };
    expect(LocalEndpointReadSchema.parse({ state: 'available', endpoint })).toEqual({
      state: 'available',
      endpoint,
    });
    expect(
      LocalEndpointReadSchema.safeParse({
        state: 'available',
        endpoint: {
          ...endpoint,
          fingerprint256: Array.from({ length: 32 }, () => 'AB').join(':'),
        },
      }).success,
    ).toBe(false);
  });

  test.each([{ state: 'none-yet' }, { state: 'unavailable' }])('is $state', (read) => {
    expect(LocalEndpointReadSchema.safeParse(read).success).toBe(true);
  });

  test('is available only with an endpoint on 127.0.0.1 over https', () => {
    expect(
      LocalEndpointReadSchema.safeParse({
        state: 'available',
        endpoint: {
          origin: 'http://127.0.0.1:50443',
          capability: 'a'.repeat(43),
          offersStartAtLogin: true,
        },
      }).success,
    ).toBe(false);
  });
});

test('refuses renderer requests to establish main-process Cloud credentials', () => {
  expect(
    ShellWindowRequestSchema.safeParse({
      kind: 'connect-cloud-brain',
      brain: { ...WORKSPACE, brainId: BRAIN_ID },
    }).success,
  ).toBe(false);
});
