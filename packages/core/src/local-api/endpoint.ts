import { z } from 'zod';
import { CLOUD_BRAIN_ROOT } from '../cloud-brain-url.ts';
import type {
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from '../public-api/error-codes.ts';

export const LOCAL_ENDPOINT_HOST = '127.0.0.1';

export const LOCAL_ENDPOINT_CAPABILITY_HEADER = 'openknowledge-local-capability';

export const LOCAL_ENDPOINT_STATE_HEADER = 'openknowledge-local-state';

export const LOCAL_ENDPOINT_STATES = [
  'signed_out',
  'cloud_unreachable',
  'outcome_unknown',
] as const;

export type LocalEndpointState = (typeof LOCAL_ENDPOINT_STATES)[number];

type PublicApiAnswerCode =
  | (typeof PUBLIC_API_ERROR_CODES)[number]
  | (typeof PUBLIC_API_TRANSPORT_ERROR_CODES)[number];

export const LOCAL_ENDPOINT_STATE_ERROR_CODES = {
  signed_out: 'UNAUTHORIZED',
  cloud_unreachable: 'SERVICE_UNAVAILABLE',
  outcome_unknown: 'GATEWAY_TIMEOUT',
} as const satisfies Readonly<Record<LocalEndpointState, PublicApiAnswerCode>>;

export const LOCAL_ENDPOINT_RELAY_SUBPROTOCOL = 'ok-relay';

export const LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE = 'ok-relay.joined';

export const LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX = 'ok-cap.';

export function localEndpointSubprotocols(capability: string): readonly [string, string] {
  return [
    LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
    `${LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX}${capability}`,
  ];
}

export const LOCAL_ENDPOINT_EVENTS_PATH = '/v1/local/events';

export const LOCAL_ENDPOINT_CLOSE_CODES = { goingAway: 1001, upstreamFailed: 1014 } as const;

export type LocalEndpointCloseCode =
  (typeof LOCAL_ENDPOINT_CLOSE_CODES)[keyof typeof LOCAL_ENDPOINT_CLOSE_CODES];

type PathTemplate = readonly (string | null)[];

const RELAYED_PATHS: readonly PathTemplate[] = [
  ['', CLOUD_BRAIN_ROOT, null, 'collab'],
  ['', 'v1', 'brains', null, 'collab'],
];

function matches(segments: readonly string[], template: PathTemplate): boolean {
  return (
    segments.length === template.length &&
    template.every((expected, index) => {
      const segment = segments[index] ?? '';
      return expected === null ? segment !== '' : segment === expected;
    })
  );
}

export function isLocalEndpointRelayPath(pathname: string): boolean {
  const segments = pathname.split('/');
  return RELAYED_PATHS.some((template) => matches(segments, template));
}

export const LOCAL_ENDPOINT_EVENT_TYPES = {
  accountChanged: 'account',
  thisComputersBrainListChanged: 'brains',
  settingsChanged: 'settings',
} as const;

export type LocalEndpointEventType =
  (typeof LOCAL_ENDPOINT_EVENT_TYPES)[keyof typeof LOCAL_ENDPOINT_EVENT_TYPES];

export const LocalEndpointEventSchema = z.object({ type: z.string().min(1) });

export type LocalEndpointEvent = z.infer<typeof LocalEndpointEventSchema>;
