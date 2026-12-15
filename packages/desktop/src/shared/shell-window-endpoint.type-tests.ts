import type { LocalEndpointRead as MainLocalEndpointRead } from '../main/background/client/host-client.ts';
import type { RequestChannels } from './ipc-channels.ts';
import type { EventChannels } from './ipc-events.ts';

declare const mainRead: MainLocalEndpointRead;
declare const origin: string;
declare const capability: string;
declare const offersStartAtLogin: boolean;

// @ts-expect-error -- main's read carries the certificate's fingerprint, which never reaches a page.
const _pushedAsMainReadsIt: EventChannels['ok:shell-window:local-endpoint']['payload'] = mainRead;
void _pushedAsMainReadsIt;

const _answeredAsMainReadsIt: RequestChannels['ok:shell-window:dispatch']['result'] = {
  kind: 'local-endpoint',
  // @ts-expect-error -- main's read carries the certificate's fingerprint, which never reaches a page.
  result: mainRead,
};
void _answeredAsMainReadsIt;

const _pushedWithoutTheFingerprint: EventChannels['ok:shell-window:local-endpoint']['payload'] = {
  state: 'available',
  endpoint: { origin, capability, offersStartAtLogin },
};
void _pushedWithoutTheFingerprint;
