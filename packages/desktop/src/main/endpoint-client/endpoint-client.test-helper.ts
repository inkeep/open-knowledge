import type { LocalEndpointHandlerOutputs } from '@inkeep/openknowledge-core/local-api';
import { onTestFinished } from 'vitest';
import type { LocalEndpointDeviceSettings } from '../../../../cli/src/background-host/endpoint/device-settings.ts';
import {
  type LocalEndpoint,
  type LocalEndpointCloud,
  startLocalEndpoint,
} from '../../../../cli/src/background-host/endpoint/local-endpoint.ts';
import {
  NO_DEVICE_SETTINGS_CALLS,
  NO_SETTINGS_CALLS,
} from '../../../../cli/src/background-host/endpoint/me-settings.test-helper.ts';
import type { LocalEndpointMySettings } from '../../../../cli/src/background-host/endpoint/me-settings.ts';

type LocalAccount = LocalEndpointHandlerOutputs['account']['get'];

export const CLOUD_ORIGIN = 'https://cloud.example';

export const SIGNED_IN = {
  kind: 'signed_in',
  cloudOrigin: CLOUD_ORIGIN,
  accountId: 'usr_ada',
  email: null,
  saved: true,
} satisfies LocalAccount;

export const SIGNED_OUT: LocalAccount = { kind: 'signed_out', cloudOrigin: CLOUD_ORIGIN };

export type AccountAnswer = LocalAccount | 'cloud_unreachable';

export interface AnsweringEndpoint {
  readonly endpoint: LocalEndpoint;
  answer(next: () => Promise<AccountAnswer>): void;
  readonly accountReads: () => number;
}

function notAsked(what: string): never {
  throw new Error(`The account read's endpoint was asked for ${what}, which no test answers.`);
}

export async function startAnsweringEndpoint(
  first: () => Promise<AccountAnswer>,
  mySettings: LocalEndpointMySettings = NO_SETTINGS_CALLS,
  deviceSettings: LocalEndpointDeviceSettings = NO_DEVICE_SETTINGS_CALLS,
): Promise<AnsweringEndpoint> {
  let answer = first;
  let reads = 0;
  const cloud: LocalEndpointCloud = {
    origin: CLOUD_ORIGIN,
    account: () => {
      reads += 1;
      return answer();
    },
    cloudRelease: () => notAsked('the Cloud release'),
    slideSourceAddress: () => notAsked('a slide source'),
    onAccountChange: () => () => undefined,
    forward: () => notAsked('a forwarded call'),
    relay: () => notAsked('a relayed socket'),
    closeRelayedSockets: async () => undefined,
    close: () => undefined,
  };
  const endpoint = await startLocalEndpoint({
    event: () => undefined,
    listBrains: () => [],
    deviceSettings,
    mySettings,
    cloud,
  });
  onTestFinished(() => endpoint.close());
  return {
    endpoint,
    answer: (next) => {
      answer = next;
    },
    accountReads: () => reads,
  };
}
