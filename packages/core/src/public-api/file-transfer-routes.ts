import { brainPublicApiSuffix, brainRouteSuffixMatches } from './brain-api-mount.ts';
import { credentialPolicyAdmits, type SignedInCredentialPolicy } from './credential-policy.ts';

export const FILE_TRANSFER_UPLOAD_USAGE = {
  method: 'get',
  path: '/v1/brains/{brainId}/uploads/usage',
} as const;

export const FILE_TRANSFER_UPLOAD_PART = {
  method: 'put',
  path: '/v1/brains/{brainId}/uploads/{uploadId}/parts/{partNumber}',
} as const;

export const FILE_TRANSFER_IMPORT_ROUTES = {
  register: { method: 'put', path: '/v1/brains/{brainId}/imports/{importId}' },
  batch: { method: 'put', path: '/v1/brains/{brainId}/imports/{importId}/batches/{batchNumber}' },
  asset: { method: 'put', path: '/v1/brains/{brainId}/imports/{importId}/asset' },
  seal: { method: 'post', path: '/v1/brains/{brainId}/imports/{importId}/seal' },
  cancel: { method: 'delete', path: '/v1/brains/{brainId}/imports/{importId}' },
} as const;

export type FileTransferImportOperation = keyof typeof FILE_TRANSFER_IMPORT_ROUTES;

export const FILE_TRANSFER_OPERATIONS = [
  {
    operationId: 'brains_uploads_usage_get',
    successStatuses: [200],
    credentials: 'api-client',
    ...FILE_TRANSFER_UPLOAD_USAGE,
  },
  {
    operationId: 'brains_uploads_parts_update',
    successStatuses: [200],
    credentials: 'api-client-or-upload-part-token',
    ...FILE_TRANSFER_UPLOAD_PART,
  },
  {
    operationId: 'brains_imports_register',
    successStatuses: [200, 201],
    credentials: 'api-client',
    ...FILE_TRANSFER_IMPORT_ROUTES.register,
  },
  {
    operationId: 'brains_imports_batches_update',
    successStatuses: [200],
    credentials: 'api-client',
    ...FILE_TRANSFER_IMPORT_ROUTES.batch,
  },
  {
    operationId: 'brains_imports_asset_update',
    successStatuses: [200],
    credentials: 'api-client',
    ...FILE_TRANSFER_IMPORT_ROUTES.asset,
  },
  {
    operationId: 'brains_imports_seal',
    successStatuses: [200],
    credentials: 'api-client',
    ...FILE_TRANSFER_IMPORT_ROUTES.seal,
  },
  {
    operationId: 'brains_imports_delete',
    successStatuses: [200],
    credentials: 'api-client',
    ...FILE_TRANSFER_IMPORT_ROUTES.cancel,
  },
] as const satisfies readonly {
  readonly operationId: string;
  readonly successStatuses: readonly number[];
  readonly credentials: SignedInCredentialPolicy;
  readonly method: string;
  readonly path: string;
}[];

export type FileTransferOperation = (typeof FILE_TRANSFER_OPERATIONS)[number];

const BRAIN_ROUTE_PREFIX = '/v1/brains/{brainId}/';

export function fileTransferOperation(
  method: string,
  pathname: string,
): FileTransferOperation | undefined {
  const suffix = brainPublicApiSuffix(pathname);
  if (suffix === undefined) return undefined;
  const wanted = (method === 'HEAD' ? 'GET' : method).toLowerCase();
  return FILE_TRANSFER_OPERATIONS.find(
    (operation) =>
      operation.method === wanted &&
      brainRouteSuffixMatches(operation.path.slice(BRAIN_ROUTE_PREFIX.length), suffix),
  );
}

const BY_BRAIN_ID_PREFIX = '/v1/brains/';

export function fileTransferAdmitsUploadPartToken(method: string, pathname: string): boolean {
  if (!pathname.startsWith(BY_BRAIN_ID_PREFIX)) return false;
  const operation = fileTransferOperation(method, pathname);
  return (
    operation !== undefined && credentialPolicyAdmits(operation.credentials, 'upload-part-token')
  );
}

export interface FileTransferImportTarget {
  readonly brainId: string;
  readonly importId: string;
  readonly batchNumber?: number;
}

export function fileTransferImportPath(
  operation: FileTransferImportOperation,
  target: FileTransferImportTarget,
): string {
  const values: Readonly<Record<string, string | undefined>> = {
    brainId: target.brainId,
    importId: target.importId,
    batchNumber: target.batchNumber === undefined ? undefined : String(target.batchNumber),
  };
  return FILE_TRANSFER_IMPORT_ROUTES[operation].path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`The ${operation} import route needs ${name}`);
    return encodeURIComponent(value);
  });
}
