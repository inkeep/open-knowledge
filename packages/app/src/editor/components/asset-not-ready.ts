import { type UploadListingState, UploadProblemSchema } from '@inkeep/openknowledge-core/uploads';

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
  const problem = UploadProblemSchema.safeParse(body);
  if (!problem.success || problem.data.type !== 'urn:openknowledge:error:asset-not-ready')
    return undefined;
  return problem.data.state === 'incomplete' ? 'incomplete' : 'uploading';
}
