import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import type { EditorServerCapabilitiesSnapshot } from '../shared/ipc-channels.ts';
import { WindowSnapshotRegistry } from './window-snapshot-registry.ts';

function createDefaultServerCapabilities(): EditorServerCapabilitiesSnapshot {
  return { storeOwnsDocIdentity: false, fileOps: ALL_FILE_OPS_CAPABILITIES };
}

export class EditorServerCapabilitiesRegistry extends WindowSnapshotRegistry<EditorServerCapabilitiesSnapshot> {
  constructor() {
    super(createDefaultServerCapabilities);
  }
}
