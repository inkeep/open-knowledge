import { LOCAL_DEVICE_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import { refusalData } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';

export function unreadableDeviceSettingsResponse(message: string): Response {
  const { body, headers, status } = publicApiErrorEnvelope(
    'CONFLICT',
    message,
    { defined: true },
    refusalData({ reason: 'settings_unreadable' }),
  );
  return new Response(body, { headers, status });
}

export function failedDeviceSettingsReadResponse(): Response {
  const { body, headers, status } = publicApiErrorEnvelope(
    'INTERNAL_SERVER_ERROR',
    'Settings kept on this device could not be read or changed.',
  );
  return new Response(body, { headers, status });
}

export function deviceSettingsRequestMethods(endpoint: LocalEndpointStandIn): string[] {
  return endpoint.requests
    .filter(({ url }) => url.pathname === LOCAL_DEVICE_SETTINGS_PATH)
    .map(({ method }) => method);
}
