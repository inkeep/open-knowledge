import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import { appVersionBelowFloor } from '@inkeep/openknowledge-core/cloud-constants';
import { HocuspocusAuthRejection, type HocuspocusAuthToken } from './auth-token-schema.ts';
import type { Room } from './room-name.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

export function runClientFormatGuard(
  room: Room,
  token: Pick<HocuspocusAuthToken, 'clientProtocolVersion' | 'clientFragmentFormat'> | undefined,
  fragmentFormat: number,
): void {
  if (token?.clientProtocolVersion === undefined) return;
  if ((token.clientFragmentFormat ?? 0) >= fragmentFormat) return;
  if (room.kind === 'system') return;
  setActiveSpanAttributes({ 'auth.reason': 'client-outdated' });
  throw new HocuspocusAuthRejection(
    'client-outdated',
    `an editor that cannot read fragment format ${fragmentFormat} cannot open ${room.name}`,
  );
}

export function runAppVersionFloorGuard(
  room: Room,
  appVersion: string | undefined,
  floor: string | null | undefined,
): void {
  if (floor === undefined || appVersion === CLIENT_RUNTIME_VERSION_FALLBACK) return;
  if (!appVersionBelowFloor(appVersion, floor)) return;
  if (room.kind === 'system') return;
  setActiveSpanAttributes({ 'auth.reason': 'client-outdated' });
  throw new HocuspocusAuthRejection(
    'client-outdated',
    `app ${appVersion} is older than this Cloud brain supports (${floor} or newer)`,
  );
}
