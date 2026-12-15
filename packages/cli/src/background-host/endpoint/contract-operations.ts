import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';

export type PathTemplate = readonly (string | null)[];

export function pathTemplate(path: string): PathTemplate {
  return path
    .split('/')
    .map((segment) => (segment.startsWith('{') && segment.endsWith('}') ? null : segment));
}

const BRAIN_IN_WORKSPACE = /^\/v1\/workspaces\/[^/]+(\/brains\/.+)$/;

let templatesByMethod: ReadonlyMap<string, readonly PathTemplate[]> | undefined;

function templates(): ReadonlyMap<string, readonly PathTemplate[]> {
  if (templatesByMethod !== undefined) return templatesByMethod;
  const compiled = new Map<string, PathTemplate[]>();
  for (const { path, route } of listPublicApiProcedures(publicApiContract)) {
    if (path[0] === 'me' && path[1] === 'settings') continue;
    compiled.set(route.method, [...(compiled.get(route.method) ?? []), pathTemplate(route.path)]);
  }
  templatesByMethod = compiled;
  return compiled;
}

export function matchesTemplate(segments: readonly string[], template: PathTemplate): boolean {
  return (
    segments.length === template.length &&
    template.every((expected, index) => {
      const segment = segments[index] ?? '';
      return expected === null ? segment !== '' : segment === expected;
    })
  );
}

function declares(method: string, path: string): boolean {
  const segments = path.split('/');
  return (templates().get(method) ?? []).some((template) => matchesTemplate(segments, template));
}

export function isForwardedPublicApiOperation(method: string, path: string): boolean {
  if (declares(method, path)) return true;
  const brainPath = BRAIN_IN_WORKSPACE.exec(path)?.[1];
  return brainPath !== undefined && declares(method, `/v1${brainPath}`);
}
