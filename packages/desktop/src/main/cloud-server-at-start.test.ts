import type { InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import { describe, expect, it } from 'vitest';
import {
  acceptSecondInstance,
  NO_CLOUD_SERVER_AT_START,
  startWithCloudServer,
} from './cloud-server-at-start.ts';

function startRig(variant: InstalledDesktopProductName, origin: string | undefined) {
  const refused: string[] = [];
  let started = 0;
  const run = () =>
    startWithCloudServer({
      variant,
      configuredOrigin: () => origin,
      refuse: (message) => refused.push(message),
      start: async () => {
        started += 1;
      },
    });
  return { run, refused, started: () => started };
}

describe("a v1 desktop app's start without a Cloud server", () => {
  it.each(['stable', 'beta', 'cloud'] as const)(
    'refuses %s with missing or invalid origins, naming OK_CLOUD_ORIGIN, and starts nothing',
    async (variant) => {
      for (const origin of [undefined, 'ftp://cloud.example', 'cloud.example']) {
        const rig = startRig(variant, origin);

        await rig.run();

        expect(rig.refused).toEqual([NO_CLOUD_SERVER_AT_START]);
        expect(NO_CLOUD_SERVER_AT_START).toContain('OK_CLOUD_ORIGIN');
        expect(rig.started()).toBe(0);
      }
    },
  );

  it.each(['stable', 'beta', 'cloud'] as const)(
    'starts %s with a configured Cloud server and refuses nothing',
    async (variant) => {
      const rig = startRig(variant, 'https://app.openknowledge.example');

      await rig.run();

      expect(rig.refused).toEqual([]);
      expect(rig.started()).toBe(1);
    },
  );
});

it('only a blank OSS launch can start without a server', async () => {
  const blank = startRig('oss', undefined);
  await blank.run();
  expect(blank.started()).toBe(1);
  const broken = startRig('oss', 'bad-origin');
  await broken.run();
  expect(broken.refused).toEqual([NO_CLOUD_SERVER_AT_START]);
  expect(broken.started()).toBe(0);
});

it('rejects a different explicit origin before icon, link and focus actions', () => {
  const service = { kind: 'configured', server: 'https://s.test' } as const;
  expect(acceptSecondInstance(service, {})).toBe(true);
  expect(acceptSecondInstance(service, { explicitOrigin: 'https://s.test/' })).toBe(true);
  expect(acceptSecondInstance(service, { explicitOrigin: 'https://other.test' })).toBe(false);
  expect(acceptSecondInstance({ kind: 'device' }, { explicitOrigin: 'https://s.test' })).toBe(
    false,
  );
  expect(acceptSecondInstance({ kind: 'device' }, {})).toBe(true);
});

it('accepts an explicit device expectation only when the running service is the device', () => {
  expect(acceptSecondInstance({ kind: 'device' }, { explicitOrigin: null })).toBe(true);
  expect(
    acceptSecondInstance(
      { kind: 'configured', server: 'https://s.test' },
      { explicitOrigin: null },
    ),
  ).toBe(false);
});
