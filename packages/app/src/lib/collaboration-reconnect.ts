import type { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
import { getControlPlane } from './brain-capabilities';

export function applyCloudReconnectBackoff(websocket: HocuspocusProviderWebsocket): void {
  if (getControlPlane().kind === 'cloud') applyCollaborationReconnectBackoff(websocket);
}
