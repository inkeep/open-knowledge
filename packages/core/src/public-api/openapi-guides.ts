import { z } from 'zod';
import { CLOUD_API_DEPRECATION_DAYS } from '../constants/cloud.ts';
import { LOCAL_SERVER_ORIGIN_TEXT } from '../local-api/admission.ts';
import {
  BUG_REPORT_WINDOW_SECONDS,
  BUG_REPORTS_PER_WINDOW,
  INVITATION_RESENDS_PER_EMAIL_PER_HOUR,
  INVITATION_RESENDS_PER_INVITER_PER_HOUR,
  INVITATIONS_PER_EMAIL_PER_DAY,
  INVITATIONS_PER_INVITER_PER_DAY,
  INVITATIONS_PER_WORKSPACE_PER_DAY,
  SKILL_REGISTRY_CREDITS_PER_MINUTE,
  SKILL_REGISTRY_PREVIEW_COST,
  SKILL_REGISTRY_READ_COST,
  SKILL_REGISTRY_WINDOW_SECONDS,
} from '../public-api-values.ts';
import type { FolderSyncStagingRefusal } from '../schemas/api/uploads.ts';
import { assetDownloadErrors } from './asset-download-openapi.ts';
import { publicApiContract } from './contract.ts';
import { brainRoutesFromContract } from './contract-derived-tables.ts';
import { LOST_LEAVE_RESPONSE } from './contract-shared.ts';
import { ERROR_PAGES_URL } from './errors/names.ts';
import { FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS } from './families/folder-sync.ts';
import { fileTransferErrors, fileTransferGuides } from './file-transfer-openapi.ts';
import { BRAIN_SEARCH_EXAMPLE_BODY } from './openapi-examples.ts';
import { listPublicApiProcedures } from './procedures.ts';
import { REQUEST_HEADERS_GUIDE } from './request-headers.ts';

const oneLine = (text: string): string => text.replaceAll(' ', '\u00a0');

export const PUBLIC_API_OVERVIEW = [
  'Use an [access token](#tag/authentication) to make your first requests to this server.',
  [
    '1. Check your account with `GET /v1/me`.',
    '2. List your workspaces with `GET /v1/workspaces`.',
    '3. List the brains in a workspace with `GET /v1/workspaces/{workspaceId}/brains`.',
  ].join('\n'),
  '[Accounts and brains](#tag/accounts-and-brains) · [Pagination](#tag/pagination) · [Errors and limits](#tag/errors-and-limits) · [Retries and removals](#tag/retries-and-removals) · [Stability](#tag/stability) · [MCP tools](/v1/mcp-tools)',
].join('\n\n');

function listText(items: readonly string[]): string {
  return new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(items);
}

const BRAIN_PATH = '/v1/brains/{brainId}';
const brainOperationIds = new Set(brainRoutesFromContract().map(({ operationId }) => operationId));

export const BRAIN_LEVEL_MANAGEMENT_SEGMENTS = [
  ...new Set(
    listPublicApiProcedures(publicApiContract)
      .filter(({ route }) => route.path === BRAIN_PATH || route.path.startsWith(`${BRAIN_PATH}/`))
      .filter(({ route }) => !brainOperationIds.has(route.operationId))
      .map(({ route }) => route.path.split('/')[4] ?? ''),
  ),
].sort();

const MANAGEMENT_SUBPATHS = listText(
  BRAIN_LEVEL_MANAGEMENT_SEGMENTS.filter((segment) => segment !== '').map(
    (segment) => `\`/${segment}\``,
  ),
);

export const ACTION_PATH_EXAMPLES = ['accept', 'publish', 'restore'];

function operationRoute(operationId: string) {
  const found = listPublicApiProcedures(publicApiContract).find(
    ({ route }) => route.operationId === operationId,
  );
  if (found === undefined) throw new Error(`No public API operation ${operationId}`);
  return found.route;
}

function operationLabel(operationId: string): string {
  return `“${operationRoute(operationId).summary}” (\`${operationId}\`)`;
}

function operationRequest(operationId: string): string {
  const { method, path } = operationRoute(operationId);
  return `\`${method} ${path}\``;
}

export function operationsWithInput(name: string): string[] {
  return listPublicApiProcedures(publicApiContract)
    .filter(({ input }) => input instanceof z.ZodObject && Object.hasOwn(input.shape, name))
    .map(({ route }) => route.operationId);
}

function queryReadList(): string {
  return listPublicApiProcedures(publicApiContract)
    .filter(({ route }) => route.method === 'QUERY' && !route.tags?.includes('folder_sync'))
    .map(({ route }) => `- ${route.summary} (\`${route.path}\`)`)
    .join('\n');
}

const FOLDER_SYNC_STAGING_REFUSALS = {
  binding_not_found:
    'Your account has no matching binding in this brain. Register the folder again',
  batch_not_found: 'The binding has no matching batch',
  operation_not_found: 'The batch has no matching operation',
  binding_revoked: 'The binding was replaced. Use the new binding',
  stale_incarnation: 'This binding version is out of date',
  batch_staging: 'The batch is still receiving pages. Finalize it first',
  batch_closed: 'The batch is closed and cannot publish any more changes',
  operation_terminal: 'The operation has already succeeded or failed',
  not_an_asset_publication: 'Only `asset_create` and `asset_update` accept uploads',
  content_mismatch: 'The file size, type or `sha256` differs from the registered value',
  name_mismatch: 'The filename differs from the last segment of the registered path',
  not_supported: 'This brain cannot stage folder sync uploads',
} satisfies Record<FolderSyncStagingRefusal, string>;

export const FOLDER_SYNC_GUIDE = [
  'Only the OpenKnowledge folder sync client uses these operations. Read the protocol version from `brains_folderSync_capabilities_get`.',
  '### Manifest hash',
  'Use the same canonical JSON for page sizes, operation hashes and the complete manifest. Send the original values in requests.',
  [
    '1. For hashing, convert each `kind` in the operation, its expectations and parent folders. Map `"after_operation"` to `"afterOperation"`, keep `"document_mode"` unchanged and replace underscores with hyphens in other kinds, such as `"document-create"` and `"new-folder"`.',
    '2. Serialize each operation as JSON with keys sorted by UTF-16 code unit and no extra whitespace. Escape strings as JavaScript’s `JSON.stringify` does: write non-ASCII characters such as `é` directly. Hash the UTF-8 bytes with SHA-256 and prefix the lowercase hexadecimal digest with `sha256:`.',
    '3. In `{"operations":[…],"protocol":1}`, put the operation hashes in order. Repeat step 2 on this object to get `manifestHash`.',
  ].join('\n'),
  '### Staging uploads',
  'OpenKnowledge Desktop stages a file for `asset_create` or `asset_update` in an open batch. Set the upload’s `target.name` to the last segment of the operation’s `path`, `size` to `content.length` and `contentType` to `content.contentType`. For `sha256`, send the 64 lowercase hex digits of `content.digest` without the `sha256:` prefix. Only the registered operation can publish the upload, through `brains_folderSync_batches_execute`.',
  'If the target operation cannot accept the upload, the API returns `400` `BAD_REQUEST` with `field` set to `target`. Check `folderSyncStagingRefusal` before retrying.',
  Object.entries(FOLDER_SYNC_STAGING_REFUSALS)
    .map(([reason, meaning]) => `- \`${reason}\` ${meaning}.`)
    .join('\n'),
  '### Execution and retries',
  'Only the OpenKnowledge folder sync client can set `executable` or run `document_mode`. Other clients’ `executable` values are ignored. Their `document_mode` requests return `409` `FOLDER_SYNC_IDENTITY_REQUIRED`.',
  [
    '- On `409` `FOLDER_SYNC_DEPENDENCY_PENDING`, check each operation in `dependsOn` with `brains_folderSync_batches_get`. If any is `refused`, stop retrying, seal the batch and review the remaining changes for a new batch. Otherwise finish pending dependencies and retry once all are `applied`.',
    '- Before acknowledgment, repeating an `applied` operation returns its original receipt without repeating the change. If `cleanup` is `pending`, the server retries cleanup and returns its latest status. A `refused` operation keeps its original reason.',
    '- After acknowledgment, retries return `409` `FOLDER_SYNC_DETAILS_COMPACTED`.',
  ].join('\n'),
  '### Refused operations',
  Object.entries(FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS)
    .map(([reason, reaction]) => `- \`${reason}\` ${reaction}`)
    .join('\n'),
].join('\n\n');

export const LOCAL_SETTINGS_ERRORS =
  'For `409 SETTINGS_UNREADABLE` on a device or personal settings change, `data.reasons` includes `settings_unreadable`. Fix the file at `data.location`. A read reports a blocked group in the setting’s `problem` and a whole-file error in `unreadable`.';

export const GUIDES = {
  name: 'Guides',
  tags: [
    {
      name: 'Authentication',
      description: 'Send your access token in the `Authorization: Bearer <token>` header.',
    },
    { name: 'Request headers', description: REQUEST_HEADERS_GUIDE },
    {
      name: 'Errors and limits',
      description: [
        'Every `/v1` error uses the same JSON format, file transfers and downloads included. The only answers without it are a `405` for an unsupported method, and on a collaboration connection a `426` for a request that is not a WebSocket upgrade and a `431` for a connection request too large to hold, which are plain text, plus a `416` for an unsatisfiable range and an error answer to `HEAD`, which have no body.',
        [
          '```json',
          '{',
          '  "code": "PLAN_LIMIT",',
          '  "message": "This workspace has reached its plan limit of 3 brains. Ask a workspace owner to upgrade the plan.",',
          '  "data": { "limit": "brainCount", "maximum": 3, "reasons": ["plan_limit"] }',
          '}',
          '```',
        ].join('\n'),
        [
          `- \`code\` names the cause, such as \`PLAN_LIMIT\` or \`WORKSPACE_READ_ONLY\`. Each code always has the same HTTP status and \`data\` fields, shown in the responses of every operation that lists it. Its kebab-case name, such as \`plan-limit\`, is its entry in the [error list](${ERROR_PAGES_URL}) and the code the CLI and MCP tools report.`,
          '- When no more specific code applies, `code` names the HTTP error: `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `PRECONDITION_FAILED`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `UNPROCESSABLE_CONTENT`, `TOO_MANY_REQUESTS`, `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE` or `GATEWAY_TIMEOUT`. A `BAD_REQUEST` for input that does not match the schema lists the problems in `data.issues`.',
          '- `NOT_FOUND` names what is missing in `data.resource`, such as `brain`, `document`, `asset`, `version`, `folder`, `workspace`, `invitation`, `member` or `import`.',
          `- An HTTP-kind code also carries \`data.type\`: \`urn:openknowledge:error:\` followed by the most specific name from the [error list](${ERROR_PAGES_URL}) the answer supports, such as \`document-not-found\` for a missing document. A cause code carries no \`data.type\`.`,
          '- `data.reason` appears only where released apps read it: `client-outdated` on a `409 CONFLICT`, and `upgrade_required` on `UPGRADE_REQUIRED`.',
          '- `data.reasons` appears only when an action that a resource reports in `capabilities` was refused. It is the action’s full `reasons` list, the same as `capabilities.<action>.reasons`, and its first entry is the code in lowercase. The local server refuses settings reads and writes from an unapproved origin with `403 INVALID_ORIGIN` before routing. A Git hold can block a folder settings write with `409 GIT_OPERATION_IN_PROGRESS`. Both refusals omit `data.reasons`.',
          '- `message` describes the error in English for developers. Use `code` to choose a message for users.',
          '- Handle a code your client does not recognize by its HTTP status, and retry it only if the response includes `Retry-After`.',
        ].join('\n'),
        'Use the `x-request-id` response header to find a request in your logs or report a `500 INTERNAL_SERVER_ERROR`. The server generates an ID unless you supply one. Use 1 to 128 letters, digits, `.`, `_` or `-`.',
        '### Access errors',
        [
          '- **`401`** Use an account access token issued for `/v1`. A token issued for `/mcp` cannot access `/v1`. If `WWW-Authenticate` includes `error="invalid_token"`, retry with a new `/v1` token.',
          '- **`403`** Cloud rejects brain requests when `Origin` differs from the web app’s origin, even with a valid access token. `INSUFFICIENT_ROLE` names the permission the operation needs in `data.permission`.',
          '- **`404`** The brain may be missing, suspended or inaccessible to your account.',
          '- **`BRAIN_ACTION_STALE` or `BRAIN_ACTION_SUPERSEDED`** Your access could not be confirmed (`503`) or changed while the request ran (`403`). Retry a read after `Retry-After`. Before [retrying an edit](#tag/retries-and-removals), check your access and read the document to see whether the edit succeeded.',
          '- **Access lost during a request** The server closes open streams. A write may still succeed even if you receive `503` or `504`.',
          '- **Deactivated accounts** Access tokens return `401`. Reactivate your account in the web app.',
        ].join('\n'),
        '### What to retry',
        'Retry an error only when the response includes `Retry-After`, and wait for its delay first. Every error that can succeed unchanged after a known delay sends it, and an error that is only sometimes temporary sends it only when it is. If `data.committed` is true, some or all of the change took effect: check what changed and do not repeat the request.',
        [
          '| Response | Meaning | What to do |',
          '| --- | --- | --- |',
          `| ${oneLine('`429` with `Retry-After`')}` +
            ' | You reached a [rate limit](#tag/rate-limits) or upload limit (`TOO_MANY_REQUESTS`), or the brain is busy (`BRAIN_BUSY`). | Wait for the specified delay before retrying. |',
          `| ${oneLine('`429` without `Retry-After`')}` +
            ' | A collaboration connection reached the open connection limit. | Connect again after another connection to the brain closes. |',
          `| ${oneLine('`429` with `data.agentHolds`')}` +
            ' | You reached your limit for open uploads in this brain. `agentHolds` counts your active uploads with `agentHold` enabled, including those created with `descriptors`. | Discard an unused upload in this brain or wait for a hold to expire. |',
          '| `503` | The request may succeed later. | Check whether a write succeeded before retrying. Retry only after `Retry-After`. |',
          '| `504 GATEWAY_TIMEOUT` or `WRITE_OUTCOME_UNKNOWN` | A read timed out, or the server could not confirm a write. | Check the current state before retrying a write. |',
          '| `507` | The workspace or brain is out of storage (`STORAGE_LIMIT_REACHED`, `STORAGE_FULL` or `STORAGE_QUOTA_EXCEEDED`). | Free up space. |',
          '| `409 CONFLICT` with `data.reason` `client-outdated` | Your app is too old to make changes. This error keeps the `CONFLICT` code. | Update to at least `data.minAppVersion`, also given in `openknowledge-min-app-version`. |',
        ].join('\n'),
        '`Retry-After` gives a delay in seconds or an HTTP date. Before repeating a write, check [Retries and removals](#tag/retries-and-removals).',
        '### Request limits',
        [
          'Requests over the size limit return `413 PAYLOAD_TOO_LARGE`.\n\n| Request body | Maximum size |\n| --- | --- |\n| Brain operation | 1 MiB |\n| Upload operation | 16 KiB |\n| Management operation | 16 KiB |\n| Add brain members, remove a workspace member or change a brain’s audience | 256 KiB |\n| Submit a bug report | 2 MiB |\n| Publish a page | 4 MiB |\n',
          '- **Timeouts.** To allow time for a `504`, set your client timeout above 15 seconds for brain reads such as document searches and above 35 seconds for management reads such as page build status. If you use one timeout, choose the longer one.',
          '- **Content type.** Use `application/json` or a `+json` type such as `application/merge-patch+json`. Other types return `415 UNSUPPORTED_MEDIA_TYPE`. File transfers send raw bytes as `application/octet-stream`; see below.',
        ].join('\n'),
        '### Other errors',
        [
          '- **Wrong account.** See [Accounts and brains](#tag/accounts-and-brains) for `PRINCIPAL_MISMATCH`.',
          '- **Unreadable settings.** When `409 SETTINGS_UNREADABLE` carries `data.location`, fix the settings file there. Unreadable Cloud themes appear under `unusable` with reason `invalid`. Reading one returns `409` without `data.location`. Contact support@openknowledge.com for help with the theme.',
          '- **Invalid agent headers.** An invalid session ID, session name or connection type returns `AGENT_HEADER_INVALID`. Check `data.field` for the header name and the message for the cause. [Request headers](#tag/request-headers) lists every header.',
        ].join('\n'),
        '### File transfer',
        'File transfers have their own request limits. Their errors follow the rules above.',
        fileTransferErrors,
        '### File downloads',
        assetDownloadErrors,
      ].join('\n\n'),
    },
    {
      name: 'Rate limits',
      description: [
        'Even if you send requests one at a time, you can reach an account limit. Requests from other sessions or to other brains can count toward the same limit.',
        [
          '- For `429 TOO_MANY_REQUESTS` with `Retry-After`, wait for the specified delay.',
          '- If a direct MCP POST returns HTTP `429` with `error.data.code` set to `rate-limited`, read `Retry-After` from the response headers. No tool ran.',
          '- If an MCP tool returns `rate-limited` with `error.data.retryAfterSeconds`, wait that many seconds before retrying.',
          '- Invitation limits return `INVITATION_LIMIT` with `Retry-After`. `data.limit` names the limit and `data.retryAt` says when it resets.',
        ].join('\n'),
        [
          '| Action | Limit | Response |',
          '| --- | --- | --- |',
          `| Management and brain operations per account | Separate limits set by the service | ${oneLine('`429` with `Retry-After`')} |`,
          `| Concurrent requests per brain and per account within a brain | Set by the service | ${oneLine('`429` with `Retry-After`')} |`,
          `| Skill registry reads across all four operations | ${SKILL_REGISTRY_CREDITS_PER_MINUTE} credits per ${SKILL_REGISTRY_WINDOW_SECONDS} seconds per account. A get with \`includeContent\` costs ${SKILL_REGISTRY_PREVIEW_COST} credits. Other reads cost ${SKILL_REGISTRY_READ_COST} each. | ${oneLine('`429` with `Retry-After`')} |`,
          `| Bug reports (\`me_bugReports_create\`) | ${BUG_REPORTS_PER_WINDOW} every ${BUG_REPORT_WINDOW_SECONDS / 60} minutes per account | ${oneLine('`429` with `Retry-After`')} |`,
          `| Invitations from one workspace | ${INVITATIONS_PER_WORKSPACE_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Invitations to one email address from one workspace | ${INVITATIONS_PER_EMAIL_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Invitations you send across all workspaces | ${INVITATIONS_PER_INVITER_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Document invitations from one workspace | ${INVITATIONS_PER_WORKSPACE_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Document invitations to one email address from one workspace | ${INVITATIONS_PER_EMAIL_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Document invitations you send across all workspaces | ${INVITATIONS_PER_INVITER_PER_DAY} in any 24 hours | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Invitation resends per email address in one workspace | ${INVITATION_RESENDS_PER_EMAIL_PER_HOUR} per hour | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
          `| Invitation resends across all workspaces | ${INVITATION_RESENDS_PER_INVITER_PER_HOUR} per hour per sender | ${oneLine('`409` `INVITATION_LIMIT`')} |`,
        ].join('\n'),
        [
          '- Document and workspace invitations count separately. Revoking an invitation does not reset the count. The first resend starts the one-hour window.',
          `- The first skill registry read starts a ${SKILL_REGISTRY_WINDOW_SECONDS}-second window. If a read would exceed the limit, \`Retry-After\` gives the remaining seconds. The request does not extend the window.`,
          '- Successful bug reports count toward the limit. A `WRITE_OUTCOME_UNKNOWN` also counts because the report may have been filed. A `503` does not count.',
        ].join('\n'),
        'See [Errors and limits](#tag/errors-and-limits) for request sizes and timeouts. For file size limits, see [Uploading files](#tag/uploading-files).',
      ].join('\n\n'),
    },
    {
      name: 'Pagination',
      description: [
        'Paginated responses include `items` and `nextCursor`. To fetch the next page, pass `nextCursor` unchanged as the `cursor` query parameter. Stop when `nextCursor` is `null`.',
        'Set `limit` to choose the page size. Most lists default to 50 items and allow up to 100. Check each operation for its limits and whether results can change between pages.',
      ].join('\n\n'),
    },
    {
      name: 'Accounts and brains',
      description: [
        '**Management operations** cover your account, workspaces, members, invitations and the brains you can access.',
        '**Brain operations** work with documents, folders, comments and settings in one brain. Document edits appear immediately in open editors.',
        `Brain operations use \`${BRAIN_PATH}/\`. Management operations include \`${BRAIN_PATH}\` itself and subpaths starting with ${MANAGEMENT_SUBPATHS}.`,
        'The [file transfer](#tag/file-transfer) endpoints for uploads have separate limits and errors. The [local server](#tag/local-server) supports most brain operations.',
        'A **member** has a role in a workspace or brain. A **folder** contains documents, assets and other folders. Use `/files` to list `FileEntry` items, `/folders/{folderId}` to read, move, copy or delete a folder and `/folders` to create one.',
        '### Permissions',
        [
          '- Workspace Members have `can_discover`. Owners and Admins can manage the workspace. Only Owners have `can_remove_owners` and `can_manage_billing`.',
          '- Everyone, including workspace Owners, needs `can_view` to read a brain or list its members. A brain role or the Team audience can grant access.',
          `- Only ${operationLabel('invitations_get')} allows anonymous access. Keep the invitation ID secret.`,
        ].join('\n'),
        '### Verify the account',
        'To prevent a request from running under the wrong account, set `openknowledge-expected-principal-id` to the `id` from `GET /v1/me`. If the IDs differ, the API returns `PRINCIPAL_MISMATCH` (`409`) before running the request, and the `openknowledge-auth-error` header contains `principal_mismatch`.',
        '### Agent attribution',
        'To credit an agent, send both `openknowledge-session-id` and `openknowledge-session-name`. Reuse both values when retrying an edit.',
        [
          '- **Session ID.** Use a unique ID for each connection. Avoid the reserved prefixes `sign-in-` and `caller-`. An ID alone credits the signed-in user. Without either header, each edit starts a new session.',
          '- **Session name.** A name alone credits the agent but does not group edits into a session. Use UTF-8 in the cloud and Latin-1 locally. Tabs and spaces are allowed. Other ASCII control characters are invalid.',
          '- **Undo.** Use the `sessionId` from the edit response.',
        ].join('\n'),
      ].join('\n\n'),
    },
    {
      name: 'Addressing brains',
      description: [
        'Each workspace and brain has an ID and an alias. App URLs use aliases. In `/acme/handbook`, `acme` identifies the workspace and `handbook` identifies the brain.',
        [
          '| To reach | Use |',
          '| --- | --- |',
          '| A brain by ID | `/v1/brains/{brainId}/…`. Brain routes in this reference use this form. |',
          '| A cloud brain by ID or alias | `GET /v1/workspaces/{workspaceId}/brains/{brainId}`, for example `/v1/workspaces/acme/brains/handbook`. |',
          '| A workspace by ID or alias | `GET /v1/workspaces/{workspaceId}`, for example `GET /v1/workspaces/acme`. |',
          '| Brains in a workspace | `GET /v1/workspaces/{workspaceId}/brains`, for example `GET /v1/workspaces/acme/brains`. |',
        ].join('\n'),
        [
          '- Each brain in a workspace has a unique alias. Use `workspaces_brains_get` to look up an alias. The shorter `/v1/brains/{brainId}` path requires an ID.',
          '- Use IDs in request bodies and query parameters.',
          '- Every brain route also works under `/v1/workspaces/{workspaceId}/brains/{brainId}/…`, with IDs or aliases. Someone a page is shared with, who cannot read the brain, can open the page from its address there: `/acme/handbook/~/guides/setup.md` is `GET /v1/workspaces/acme/brains/handbook/documents/lookup?path=guides/setup.md`.',
          '- You can mix IDs and aliases in the same path. An exact ID takes precedence over an alias.',
          '- Old workspace aliases still work after a rename. An old brain alias works until another brain claims it or the brain moves to another workspace. Store IDs for long-lived references.',
          '- On a local server, use `/v1/brains/local` or replace `local` with the brain ID.',
        ].join('\n'),
      ].join('\n\n'),
    },
    {
      name: 'Paths and methods',
      description: [
        '### Read with a JSON body',
        'Most reads use `GET`. The reads below use [`QUERY`](https://www.rfc-editor.org/rfc/rfc10008.html) so you can send JSON in the request body. If you lose the response, you can safely send the same request again.',
        `For example, send \`${JSON.stringify(BRAIN_SEARCH_EXAMPLE_BODY)}\` to ${operationRequest('brains_search')}.`,
        queryReadList(),
        '### Actions',
        `Use \`POST\` for actions such as ${listText(ACTION_PATH_EXAMPLES.map((ending) => `\`/${ending}\``))}. To add existing workspace members to a brain, use ${operationRequest('brains_members_add')}.`,
        '### Listing and creating brains',
        'List or create brains with `GET` or `POST` at `/v1/workspaces/{workspaceId}/brains`. See [Addressing brains](#tag/addressing-brains) for alias lookup.',
        '### Naming a document',
        'Use the document ID for links that need to survive a rename or move.',
        [
          '| Identifier | Example | Changes on rename or move |',
          '| --- | --- | --- |',
          '| `path` includes the extension and is relative to the brain. | `notes/plan.md` | Yes |',
          '| Document ID (`doc_` prefix or UUID) | `doc_…` | No |',
        ].join('\n'),
        [
          '- Use `documentId` or, where supported, the full `path`.',
          `- Link queries accept \`path\`, \`paths\` or \`sourcePaths\`. Link and tag results include \`id\` and \`path\`. ${operationLabel('brains_links_backlinkCounts_get')} returns counts keyed by the input paths.`,
          `- ${operationLabel('brains_comments_list')} and ${operationLabel('brains_comments_create')} take \`documentId\` or \`path\`. Other comment operations take a thread or message ID.`,
          '- Use `documentId` in the URL for metadata, content, headings, sharing, versions, storage usage and shared documents, and to move, copy or delete a document (`…/move`, `…/duplicate` and `DELETE`). A move takes the destination `path` in its body. Pass `documentId` to filter site pages, publish a page or manage document invitations.',
        ].join('\n'),
        `To find a document’s ID, call ${operationLabel('brains_documents_lookup')} or ${operationLabel('brains_documents_content_lookup')} with its \`path\`. Store the ID when a reference must survive a rename.`,
      ].join('\n\n'),
    },
    {
      name: 'Local server',
      description: [
        'Run `openknowledge start` or open the desktop app to start a local server for one brain. Use `local` as the `brainId`. You don’t need an access token.',
        `You can create and edit documents in a local folder through \`/v1\`. On success, ${operationLabel('brains_documents_create')} returns \`201\` and ${operationLabel('brains_documents_content_write')} returns \`200\`.`,
        '### Local limitations',
        [
          '- Account and workspace management require the cloud.',
          '- You can upload, read and download files and browse the skill registry. Local servers do not support skill management or skill imports, asset versions, upload usage, or listing or refreshing uploads. Version downloads return `404`.',
        ].join('\n'),
        '### How its uploads differ',
        '[Create, send, complete](#tag/uploading-files) works as it does in Cloud, with these differences:',
        [
          '- **Size.** A file can be at most 20 MiB and is sent as one part.',
          '- **Refused options.** A `folder_sync` target, `descriptors` and `requestId` answer `BAD_REQUEST`.',
          '- **Documents.** An editable Markdown or text file returns a `result` of kind `document`. Other uploads, including oversized Markdown, are stored as assets.',
          '- **Names that differ only by letter case.** A `new` target reuses the stored file when its bytes match, and otherwise takes a numbered name. Only `naming` `exact` answers `ASSET_NAME_REFUSED`, with `data.nameReason` `case_clash`.',
          '- **Not indexed yet.** Completing can answer `CONCURRENT_OPERATION` while the server still indexes the stored file. Wait for `Retry-After`, then complete the same upload again. Until then a part, an end and a delete answer the same and change nothing. A create whose destination already holds the same bytes can also answer `CONCURRENT_OPERATION` until the server indexes that version. Wait for `Retry-After`, then repeat the create.',
          '- **Sessions end with the server.** Uploads are kept in memory. After a restart, an upload’s ID answers `404` and its `idempotencyKey` starts a new upload. A retry does not replay an `existing_asset` answer: the server checks the folder again.',
          '- **Expiry.** An upload that has not completed expires after 24 hours without progress, or 30 minutes with `agentHold`. There is no limit on its total age.',
          '- **Attribution.** An upload is recorded as a folder change by the local account. Agent headers sent with it are not recorded.',
          '- **Part errors.** If the local server blocks a part upload because of where the request came from, it returns `403` with the [standard JSON error body](#tag/errors-and-limits).',
        ].join('\n'),
        '### Connecting to the local server',
        'Connect from the same machine using a loopback address such as `localhost` or `127.0.0.1`. The server refuses forwarding headers such as `X-Forwarded-For`.',
        LOCAL_SERVER_ORIGIN_TEXT,
        'Use `local` in the path. If you also send `openknowledge-brain-id` as a header or query parameter, use the brain’s actual ID. A nonempty value that names a different brain returns `421 BRAIN_MISMATCH`.',
        'See `/v1/local/openapi.json` for local-only operations.',
        '### Local errors',
        [
          '- For `409 SETTINGS_UNREADABLE` on a local settings change, fix the file at `data.location` when it is given. A brain read reports a blocked group in the affected setting’s `problem` and a whole-file error in `unreadable`.',
          '- A `503` can mean the server couldn’t read or write the configuration file. Check the message for the file name and error code.',
          '- `499 CLIENT_CLOSED_REQUEST` means the client closed the connection.',
        ].join('\n'),
        'Everything else follows [Errors and limits](#tag/errors-and-limits).',
      ].join('\n\n'),
    },
    {
      name: 'Retries and removals',
      description: [
        'For [file transfers](#tag/file-transfer), follow the retry instructions for that operation. For other requests, check the operation’s `x-openknowledge` fields.',
        [
          '- **`effect`** identifies reads, creates, updates, deletes and actions. Reads, including `QUERY`, can record history and count toward rate limits. All other operations are writes. See [Paths and methods](#tag/paths-and-methods).',
          '- **`idempotent: true`** means repeating the same request has the same effect. The response can differ. For example, a second delete can return `404`. If the first request changed your permissions or the resource revision, a retry can return `403` or `412`.',
          '- **Writes without `idempotent`** can apply twice. Check the current state before retrying.',
          '- **`destructive: true`** flags a deletion. Check the operation description for what remains. Other writes, such as replacing brain members, can also remove access.',
        ].join('\n'),
        'For a role change or removal, reuse the version from the original request. On `412`, review the current access before submitting a new change. Check before repeating an add. It could restore access that someone has since removed.',
        LOST_LEAVE_RESPONSE,
        'Delete a brain using its stable ID. An alias can point to a different brain later. Keep the original `expectedWorkspaceId` when retrying. The server compares the current workspace ID only. If the brain moved away and came back, the IDs match.',
        '### Retrying comments and replies',
        'Resend the original text with the same `idempotencyKey`, even if someone edited the comment or updated a link. If the server can’t match the request to the original, it returns `IDEMPOTENCY_KEY_REUSED`. Check the thread before posting again. A retry never restores a deleted comment.',
        '### Retrying document and file changes',
        'For operations that accept `idempotencyKey`, generate a new UUID for each change. To retry, use the same account, key and request, even if the first attempt is still running.',
        'Reusing an active key for a different request returns `IDEMPOTENCY_KEY_REUSED`. The key still belongs to the original request, even when the error says `committed: false`.',
        'Except for key mismatches, you can reuse the key if the first attempt returns `committed: false` or a `400`, `403`, `404`, `409` or `412` response without `committed`. Correct the request or wait for `Retry-After` before retrying.',
        '#### Editing text and frontmatter',
        'For `brains_documents_content_write`, `brains_documents_content_findReplace` and `brains_documents_content_frontmatter_patch`, keep the same document, body (including `ifMatch` and `summary`) and editing session. Reuse `openknowledge-session-id` if you sent it. A matching retry waits for an edit in progress or returns the original result while it’s available. A mismatch returns `IDEMPOTENCY_KEY_REUSED`.',
        [
          '- **Expiration.** Cloud keys expire 10 minutes after the first attempt. Local keys last up to 10 minutes and expire when the server stops. After expiration, a retry can repeat the edit. Send `ifMatch` to get `412` if the text has changed. Undoing an edit can make the original tag valid again.',
          '- **Unknown outcome.** If a retry returns `WRITE_OUTCOME_UNKNOWN` or `STORAGE_ERROR`, check the document. With `committed: true`, never repeat the edit. Otherwise, use a new key only if the change is missing.',
          '- **Busy.** For `CONCURRENT_OPERATION` or `TOO_MANY_AGENT_SESSIONS`, wait for the delay in `Retry-After` and retry with the same key.',
        ].join('\n'),
        '#### Other file operations',
        'These rules apply to document creation, import, undo, folder creation, and the move and duplicate operations of documents, folders and assets. A key mismatch returns `IDEMPOTENCY_KEY_REUSED`.',
        [
          '- **Expiration.** Keys can expire before the 10-minute limit. Local servers clear keys on shutdown. Once a key expires, a retry can repeat the change.',
          '- **Unknown outcome.** `WRITE_OUTCOME_UNKNOWN` means the server couldn’t confirm whether the change took effect. Check the current state before retrying, even with the same key.',
          '- **Busy.** For `CONCURRENT_OPERATION`, follow `Retry-After`.',
        ].join('\n'),
      ].join('\n\n'),
    },
    {
      name: 'Stability',
      description: [
        'Operations declare their status in `x-stability-level` (`draft`, `alpha`, `beta` or `stable`).',
        'These guarantees apply from the first stable release of OpenKnowledge 1.x:',
        [
          '- Released operations, parameters and fields remain compatible at every stability level. Removing one requires deprecation in a prior release.',
          '- A field returned by every successful response stays available, even after deprecation.',
          `- Deprecated \`beta\` and \`stable\` features remain available until \`x-sunset\`. The minimum notice is ${CLOUD_API_DEPRECATION_DAYS.beta} days for beta and ${CLOUD_API_DEPRECATION_DAYS.stable} days for stable. Check \`appMajor\` at \`/.well-known/openknowledge-cloud\` for the current major app version.`,
        ].join('\n'),
        '### Deprecated operations',
        'The spec publishes an `x-sunset` date and, if there is a replacement, names its operationId in `x-openknowledge-replacement`.',
        'Responses carry the deprecation date in `Deprecation` as `@` followed by Unix seconds ([RFC 9745](https://www.rfc-editor.org/rfc/rfc9745.html#section-2.1)). `Sunset` gives the withdrawal date as an HTTP date ([RFC 8594](https://www.rfc-editor.org/rfc/rfc8594.html#section-3)). A request refused before the operation runs can omit these headers.',
        '### Handling new fields and values',
        [
          '- A model shared with responses can allow extra fields in the schema that the server rejects in requests. Preserve extension keys where explicitly allowed, such as in a custom theme’s `scheme`.',
          '- Ignore response fields your client does not recognize.',
          '- For `x-extensible-enum`, follow the field’s guidance for new values or treat them as unknown.',
          '- An `x-openknowledge-closed-enum` can gain values only in a declared breaking change.',
          '- A union marked `x-openknowledge-open-union` can gain branches with a new `kind`. Handle an object whose `kind` you do not recognize as unknown, and keep it rather than dropping it.',
          '- For grouped alternatives, use the outer union’s marker. On a `beta` or `stable` operation, adding a branch to a union marked `x-openknowledge-closed-union` requires a declared breaking change.',
        ].join('\n'),
      ].join('\n\n'),
    },
    ...fileTransferGuides,
  ],
};
