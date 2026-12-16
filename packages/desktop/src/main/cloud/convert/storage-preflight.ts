import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import type { ConvertStorageBytes } from '../../../shared/convert-host-protocol.ts';

export type WorkspaceStorageMeasure = keyof ConvertStorageBytes;

export type WorkspaceStorageRoom = Readonly<
  Record<WorkspaceStorageMeasure, { readonly used: number; readonly limit: number | null }>
>;

export type CrossedStorageLimit =
  | {
      readonly kind: 'workspace';
      readonly limit: WorkspaceStorageMeasure;
      readonly maximum: number;
    }
  | { readonly kind: 'brain'; readonly maximum: number };

const WORKSPACE_MEASURES = [
  'documentStorage',
  'assetStorage',
] as const satisfies readonly WorkspaceStorageMeasure[];

export function firstCrossedStorageLimit(
  sizes: ConvertStorageBytes,
  workspace: WorkspaceStorageRoom,
): CrossedStorageLimit | null {
  for (const limit of WORKSPACE_MEASURES) {
    const adds = sizes[limit];
    const { used, limit: maximum } = workspace[limit];
    if (adds > 0 && maximum !== null && used + adds > maximum)
      return { kind: 'workspace', limit, maximum };
  }
  if (sizes.assetStorage > CLOUD_BRAIN_STORAGE_QUOTA.limitBytes)
    return { kind: 'brain', maximum: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes };
  return null;
}
