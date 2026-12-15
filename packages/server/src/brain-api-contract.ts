import {
  ASSET_RENAME_REFERENCE_CEILING,
  CreateFolderRequestSchema,
  CreateFolderSuccessSchema,
  CreatePageRequestSchema,
  CreatePageSuccessSchema,
  DeletePathRequestSchema,
  DeletePathSuccessSchema,
  DuplicatePathRequestSchema,
  DuplicatePathSuccessSchema,
  LINK_CANDIDATE_PAGE_CAP,
  RenamePathRequestSchema,
  RenamePathSuccessSchema,
  RollbackRequestSchema,
  RollbackSuccessSchema,
  ServerInfoSuccessSchema,
} from '@inkeep/openknowledge-core';
import { z } from 'zod';
import type { RouteConfig } from './api-contract.ts';
import { brainApiSecurityRequirements } from './brain-api-security.ts';
import { apiValidationResponses } from './http/fetch-request.ts';
import { apiProblemRef } from './http/fetch-response.ts';
import { RENAME_CANDIDATE_BYTE_BUDGET } from './storage/providers.ts';

const emptyQuery = z.object({}).loose();

function jsonResponse(schema: z.ZodType, description: string) {
  return {
    description,
    content: { 'application/json': { schema } },
  };
}

export function problemResponseSpec(description: string) {
  return {
    description,
    content: {
      'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
    },
  };
}

export const PROJECT_CREDENTIAL_REFUSAL =
  'The account credential was absent, invalid, expired, or revoked.';

const accessErrors = {
  401: problemResponseSpec(PROJECT_CREDENTIAL_REFUSAL),
  403: problemResponseSpec(
    'The authenticated principal is not admitted to this project operation.',
  ),
  405: apiProblemRef('MethodNotAllowed'),
  500: apiProblemRef('InternalServerError'),
  503: problemResponseSpec('Project identity or the requested project capability is unavailable.'),
};

export function readResponses(schema: z.ZodType, description: string) {
  return {
    200: jsonResponse(schema, description),
    400: apiProblemRef('InvalidRequest'),
    404: problemResponseSpec('The requested project resource was not found.'),
    ...accessErrors,
  };
}

export function jsonBody<Schema extends z.ZodType>(schema: Schema) {
  return {
    required: true as const,
    content: { 'application/json': { schema } },
  };
}

export function writeResponses(schema: z.ZodType, description: string) {
  const request = { body: jsonBody(z.unknown()) };
  return {
    200: jsonResponse(schema, description),
    ...apiValidationResponses(request),
    401: accessErrors[401],
    403: accessErrors[403],
    404: problemResponseSpec('The target project resource was not found.'),
    405: accessErrors[405],
    409: problemResponseSpec('The command conflicts with current project state.'),
    500: accessErrors[500],
    501: problemResponseSpec(
      'The selected project storage backend does not implement this command.',
    ),
    503: accessErrors[503],
  };
}

export const brainServerInfoGetOperation = {
  method: 'get',
  path: '/api/server-info',
  operationId: 'getProjectServerInfo',
  tags: ['Project runtime'],
  security: brainApiSecurityRequirements,
  request: { query: emptyQuery },
  responses: readResponses(ServerInfoSuccessSchema, 'Project runtime capabilities and identity.'),
} as const satisfies RouteConfig;

export const brainCreateFolderOperation = {
  method: 'post',
  path: '/api/create-folder',
  operationId: 'createProjectFolder',
  description:
    'Requires can_edit on the project when credential-bound project actions are supplied. Unbound local and roles-off callers retain existing admission.',
  tags: ['Project documents'],
  security: brainApiSecurityRequirements,
  request: { body: jsonBody(CreateFolderRequestSchema) },
  responses: writeResponses(CreateFolderSuccessSchema, 'The created project folder.'),
} as const satisfies RouteConfig;

export const brainCreatePageOperation = {
  method: 'post',
  path: '/api/create-page',
  operationId: 'createProjectPage',
  description:
    'Requires can_edit on the project when credential-bound project actions are supplied. Unbound local and roles-off callers retain existing admission.',
  tags: ['Project documents'],
  security: brainApiSecurityRequirements,
  request: {
    body: jsonBody(
      CreatePageRequestSchema.extend({
        content: z.string().optional(),
        executable: z.boolean().optional().meta({
          description:
            'Marks the new document executable, as a script with its executable permission set is. Honored only from the sync client of a bound folder whose folder sync identity is current; ignored from any other caller, whose new document is never executable.',
        }),
      }),
    ),
  },
  responses: writeResponses(CreatePageSuccessSchema, 'The created project page.'),
} as const satisfies RouteConfig;

export const brainRenamePathOperation = {
  method: 'post',
  path: '/api/rename-path',
  operationId: 'renameProjectPath',
  description:
    'Requires can_edit on the project when credential-bound project actions are supplied, including renaming and moving files, folders and assets and rewriting the links that point to them. Unbound local and roles-off callers retain existing admission.',
  tags: ['Project document commands'],
  security: brainApiSecurityRequirements,
  request: { body: jsonBody(RenamePathRequestSchema) },
  responses: {
    ...writeResponses(
      RenamePathSuccessSchema,
      `The project paths renamed by the command. A document or folder rename lands whenever the move itself is valid: \`rewrittenDocs\` lists the documents whose links were rewritten, \`skippedDocs\` the linking documents left as they were with the reason, and \`linksNotRewritten\` why no link, or no further link, was rewritten, such as more than ${LINK_CANDIDATE_PAGE_CAP.toLocaleString('en-US')} documents that may link to the renamed documents or those documents holding more than ${RENAME_CANDIDATE_BYTE_BUDGET / (1024 * 1024)} MiB of text. Do not repeat the move; fix the links it names by hand.`,
    ),
    422: problemResponseSpec(
      `Nothing was changed, and sending the request again is refused the same way. On a cloud project, an asset rename is refused with \`rename-too-many-documents\` when more than ${LINK_CANDIDATE_PAGE_CAP.toLocaleString('en-US')} documents, or documents holding more than ${RENAME_CANDIDATE_BYTE_BUDGET / (1024 * 1024)} MiB of text, mention the asset. An asset rename is also refused with \`rename-too-many-documents\` when more than ${ASSET_RENAME_REFERENCE_CEILING} documents link it. A document or folder rename is never refused for the documents that link it: it lands and reports them.`,
    ),
    503: problemResponseSpec(
      `Project identity or the requested project capability is unavailable, or, with \`links-not-ready\`, not every document that may link to what the rename moves can be found yet because recently changed or imported documents are still being indexed, or the brain is still indexing its links after an OpenKnowledge update or import. A \`links-not-ready\` problem carries \`committed: false\` and a \`Retry-After\` header: nothing was changed, and this refusal clears once indexing finishes, which takes longer the larger the brain or import. The request can then still be refused for another reason.`,
    ),
  },
} as const satisfies RouteConfig;

export const brainDeletePathOperation = {
  method: 'post',
  path: '/api/delete-path',
  operationId: 'deleteProjectPath',
  description:
    'Requires can_edit on the containing project when credential-bound project actions are supplied, including deletion of contained files, folders and assets. This does not authorize deleting the project itself. Unbound local and roles-off callers retain existing admission.',
  tags: ['Project document commands'],
  security: brainApiSecurityRequirements,
  request: { body: jsonBody(DeletePathRequestSchema) },
  responses: writeResponses(
    DeletePathSuccessSchema,
    'The project documents deleted by the command.',
  ),
} as const satisfies RouteConfig;

export const brainDuplicatePathOperation = {
  method: 'post',
  path: '/api/duplicate-path',
  operationId: 'duplicateProjectPath',
  description:
    'Requires can_edit on the project when credential-bound project actions are supplied, including duplication of files, folders and assets. Unbound local and roles-off callers retain existing admission.',
  tags: ['Project document commands'],
  security: brainApiSecurityRequirements,
  request: { body: jsonBody(DuplicatePathRequestSchema) },
  responses: writeResponses(
    DuplicatePathSuccessSchema,
    'The duplicated project path and the documents it created.',
  ),
} as const satisfies RouteConfig;

function historyWriteResponses(schema: z.ZodType, description: string) {
  return {
    ...writeResponses(schema, description),
    410: problemResponseSpec(
      "The version can no longer be read, because its stored history is incomplete or damaged, or because loading the page crashed the brain's server and the brain now refuses it; retrying does not help. The message says which.",
    ),
  };
}

export const brainRollbackOperation = {
  method: 'post',
  path: '/api/rollback',
  operationId: 'restoreProjectDocumentVersion',
  tags: ['Project history'],
  security: brainApiSecurityRequirements,
  request: { body: jsonBody(RollbackRequestSchema) },
  responses: historyWriteResponses(RollbackSuccessSchema, 'The restored project document version.'),
} as const satisfies RouteConfig;

export const portableBrainOperations = [
  brainServerInfoGetOperation,
  brainCreateFolderOperation,
  brainCreatePageOperation,
  brainRenamePathOperation,
  brainDeletePathOperation,
  brainDuplicatePathOperation,
  brainRollbackOperation,
] as const satisfies readonly RouteConfig[];
