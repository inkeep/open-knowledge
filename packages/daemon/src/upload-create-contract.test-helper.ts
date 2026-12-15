import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import type { UploadCreateRequest, UploadTarget } from '@inkeep/openknowledge-core/uploads';

const [createInput] = publicApiContract.brains.uploads.create['~orpc'].inputSchemas ?? [];
if (createInput === undefined) throw new Error('brains.uploads.create declares no input schema');

function acceptedByCreate(input: unknown): boolean {
  const result = createInput['~standard'].validate(input);
  if (result instanceof Promise)
    throw new Error('the upload create input schema validates asynchronously');
  return result.issues === undefined;
}
const CREATE_ROUTE = /\/v1\/brains\/([^/]+)\/uploads$/;

export function uploadCreateBodyRefusal(
  url: string,
  init: RequestInit | undefined,
): Response | null {
  const route = CREATE_ROUTE.exec(new URL(url).pathname);
  if (route === null || init?.method !== 'POST' || typeof init.body !== 'string') return null;
  const body: unknown = JSON.parse(init.body);
  const brainId = decodeURIComponent(route[1] ?? '');
  const input = typeof body === 'object' && body !== null ? { ...body, brainId } : body;
  if (acceptedByCreate(input)) return null;
  return Response.json(
    {
      defined: true,
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
      data: { type: 'urn:openknowledge:error:invalid-request' },
    },
    { status: 400 },
  );
}

export function sentUploadTarget(body: string): UploadTarget {
  return (JSON.parse(body) as UploadCreateRequest).target;
}
