import type { ErrorName } from './names.ts';

const MISSING_RESOURCE_ERROR_NAMES = {
  document: 'document-not-found',
  asset: 'asset-not-found',
  brain: 'unknown-brain',
  version: 'version-not-found',
  import: 'import-not-found',
  binding: 'folder-sync-binding-not-current',
  batch: 'batch-not-found',
  operation: 'operation-not-found',
  thread: 'comment-thread-not-found',
  message: 'comment-message-not-found',
} as const satisfies Readonly<Record<string, ErrorName>>;

export function missingResourceErrorName(resource: unknown): ErrorName | undefined {
  return typeof resource === 'string' && Object.hasOwn(MISSING_RESOURCE_ERROR_NAMES, resource)
    ? MISSING_RESOURCE_ERROR_NAMES[resource as keyof typeof MISSING_RESOURCE_ERROR_NAMES]
    : undefined;
}
