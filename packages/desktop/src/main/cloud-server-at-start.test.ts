import type { PackagedDesktopProductName } from '@inkeep/openknowledge-core';
import { describe, expect, it } from 'vitest';
import { NO_CLOUD_SERVER_AT_START, startWithCloudServer } from './cloud-server-at-start.ts';

function startRig(variant: PackagedDesktopProductName, origin: string | undefined) {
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
