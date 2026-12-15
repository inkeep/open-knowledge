import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import { appVersionBelowFloor } from '@inkeep/openknowledge-core/cloud-constants';
import { HocuspocusAuthRejection, type HocuspocusAuthToken } from './auth-token-schema.ts';
import { isSystemDoc } from './cc1-broadcast.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

export function runClientFormatGuard(
  documentName: string,
  token: Pick<HocuspocusAuthToken, 'clientProtocolVersion' | 'clientFragmentFormat'> | undefined,
  fragmentFormat: number,
): void {
  if (token?.clientProtocolVersion === undefined) return;
  if ((token.clientFragmentFormat ?? 0) >= fragmentFormat) return;
  if (isSystemDoc(documentName)) return;
  setActiveSpanAttributes({ 'auth.reason': 'client-outdated' });
  throw new HocuspocusAuthRejection(
    'client-outdated',
    `an editor that cannot read fragment format ${fragmentFormat} cannot open ${documentName}`,
  );
}

export function runAppVersionFloorGuard(
  documentName: string,
  appVersion: string | undefined,
  floor: string | null | undefined,
): void {
  if (floor === undefined || appVersion === CLIENT_RUNTIME_VERSION_FALLBACK) return;
  if (!appVersionBelowFloor(appVersion, floor)) return;
  if (isSystemDoc(documentName)) return;
  setActiveSpanAttributes({ 'auth.reason': 'client-outdated' });
  throw new HocuspocusAuthRejection(
    'client-outdated',
    `app ${appVersion} is older than this Cloud brain supports (${floor} or newer)`,
  );
}
