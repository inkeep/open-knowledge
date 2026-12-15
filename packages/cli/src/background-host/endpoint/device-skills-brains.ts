import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { BRAIN_ID_HEADER, createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import type { DeviceSkillsBrain } from '@inkeep/openknowledge-server/device-skills-api';

export interface DeviceSkillsBrainsOptions {
  readonly localBrain: (brainId: string) => Promise<ImportedLocalBrain | undefined>;
  readonly startFolder: (brain: ImportedLocalBrain) => Promise<string>;
  readonly failed?: (error: unknown) => void;
  readonly cloud?:
    | { readonly origin: string; readonly token: () => Promise<string | undefined> }
    | undefined;
}

const connection = { connectionType: 'desktop' } as const;

async function bytesAt(address: string, headers: Record<string, string> = {}): Promise<Uint8Array> {
  const response = await fetch(address, { headers });
  if (!response.ok) throw new Error(`A skill file could not be read: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export function createDeviceSkillsBrains(
  options: DeviceSkillsBrainsOptions,
): (brainId: string) => Promise<DeviceSkillsBrain> {
  return async (brainId) => {
    const local = await options.localBrain(brainId);
    if (local !== undefined) {
      let base: string;
      try {
        base = await options.startFolder(local);
      } catch (error) {
        options.failed?.(error);
        return { kind: 'brain_unreachable' };
      }
      const headers = { [BRAIN_ID_HEADER]: brainId };
      return {
        kind: 'brain',
        brainId,
        api: createPublicApiClient({
          origin: base,
          connection,
          headers,
          validation: 'except-outputs',
        }),
        bytes: (path) =>
          bytesAt(`${base}/${path.split('/').map(encodeURIComponent).join('/')}`, {
            ...headers,
            [CONNECTION_TYPE_HEADER]: connection.connectionType,
          }),
      };
    }
    const { cloud } = options;
    if (cloud === undefined) return { kind: 'not_found' };
    let token: string | undefined;
    try {
      token = await cloud.token();
    } catch (error) {
      options.failed?.(error);
      return { kind: 'brain_unreachable' };
    }
    if (token === undefined) return { kind: 'signed_out' };
    const api = createPublicApiClient({
      origin: cloud.origin,
      connection,
      token: () => token,
      validation: 'except-outputs',
    });
    return {
      kind: 'brain',
      brainId,
      api,
      bytes: async (path) => {
        const { link } = await api.brains.assets.lookup({
          brainId,
          path,
          includeDownloadLink: true,
        });
        if (!link) throw new Error(`A skill file could not be read: ${path}`);
        return bytesAt(link);
      },
    };
  };
}
