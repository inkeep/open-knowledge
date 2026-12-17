import {
  type UploadListingState,
  UploadListingStateSchema,
} from '@inkeep/openknowledge-core/uploads';
import * as z from 'zod';

const AssetNotReadySchema = z.object({
  code: z.literal('ASSET_NOT_READY'),
  data: z.object({ state: UploadListingStateSchema.optional() }).optional(),
});

export async function assetNotReadyState(
  response: Pick<Response, 'status' | 'text'>,
): Promise<UploadListingState | undefined> {
  if (response.status !== 409) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    return undefined;
  }
  const refusal = AssetNotReadySchema.safeParse(body);
  if (!refusal.success) return undefined;
  return refusal.data.data?.state === 'incomplete' ? 'incomplete' : 'uploading';
}
