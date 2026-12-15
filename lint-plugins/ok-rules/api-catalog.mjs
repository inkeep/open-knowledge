import { API_OPERATION_IDS, API_OPERATION_PATHS } from './api-catalog.generated.mjs';

const PARAMETER = Symbol('parameter');

export const INTERPOLATION = '\u0000';

function pathSegments(path) {
  return path
    .split('/')
    .map((segment) =>
      /^\{[^}]+\}$/.test(segment) || /^:\w+$/.test(segment) || segment === INTERPOLATION
        ? PARAMETER
        : segment,
    );
}

let cached;

export function apiCatalog() {
  cached ??= {
    operationIds: new Set(API_OPERATION_IDS),
    paths: API_OPERATION_PATHS.map(pathSegments),
  };
  return cached;
}

export function namesApiPath(text, catalogPaths) {
  const path = text.split(/[?#]/)[0];
  if (!path.startsWith('/') || path.includes('*')) return false;
  const segments = pathSegments(path);
  if (segments.some((segment) => typeof segment === 'string' && segment.includes(INTERPOLATION)))
    return false;
  return catalogPaths.some(
    (template) =>
      template.length === segments.length &&
      template.every((part, index) =>
        part === PARAMETER ? segments[index] !== '' : part === segments[index],
      ),
  );
}
