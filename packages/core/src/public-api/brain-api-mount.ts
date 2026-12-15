import { isSafePathSegment } from '../resource-id-format.ts';

export const LOCAL_API_PATH_PREFIX = '/v1/local/';

const BY_ID_PATH = /^\/v1\/brains\/([^/]+)\/(.+)$/;
const BY_WORKSPACE_PATH = /^\/v1\/workspaces\/([^/]+)\/brains\/([^/]+)\/(.+)$/;

export function brainPublicApiSuffix(pathname: string): string | undefined {
  return BY_ID_PATH.exec(pathname)?.[2] ?? BY_WORKSPACE_PATH.exec(pathname)?.[3];
}

export function brainRouteSuffixMatches(template: string, suffix: string): boolean {
  const expected = template.split('/');
  const actual = suffix.split('/');
  return (
    expected.length === actual.length &&
    expected.every((segment, index) => {
      const candidate = actual[index] ?? '';
      return segment.startsWith('{') ? candidate !== '' : segment === candidate;
    })
  );
}

export type BrainApiMount =
  | { readonly by: 'brain'; readonly brainId: string }
  | { readonly by: 'workspace'; readonly workspaceId: string; readonly brainId: string };

export function brainApiMountPath(mount: BrainApiMount): `/v1/${string}` {
  const brain = encodeURIComponent(mount.brainId);
  return mount.by === 'brain'
    ? `/v1/brains/${brain}`
    : `/v1/workspaces/${encodeURIComponent(mount.workspaceId)}/brains/${brain}`;
}

export function readBrainApiPathId(segment: string): string | undefined {
  try {
    const id = decodeURIComponent(segment);
    return isSafePathSegment(id) ? id : undefined;
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

export function brainApiMountOf(pathname: string): BrainApiMount | undefined {
  const direct = BY_ID_PATH.exec(pathname);
  if (direct !== null) {
    const brainId = readBrainApiPathId(direct[1]);
    return brainId === undefined ? undefined : { by: 'brain', brainId };
  }
  const scoped = BY_WORKSPACE_PATH.exec(pathname);
  if (scoped === null) return undefined;
  const workspaceId = readBrainApiPathId(scoped[1]);
  const brainId = readBrainApiPathId(scoped[2]);
  return workspaceId === undefined || brainId === undefined
    ? undefined
    : { by: 'workspace', workspaceId, brainId };
}
