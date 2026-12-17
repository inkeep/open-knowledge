import { CLIENT_VERSION_HEADER, CONNECTION_TYPE_HEADER } from '../client-version.ts';
import { CLOUD_REQUEST_HEADER } from '../cloud-request-headers.ts';
import { ASSET_DELIVERY_HEADER } from '../constants/asset-links.ts';
import { NO_CREDIT_SESSION_HEADERS } from './agent-headers.ts';
import { headerParameter, type PublicApiHeader } from './define.ts';
import { FOLDER_SYNC_IDENTITY_HEADER } from './folder-sync-refusals.ts';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from './session-headers.ts';

export const EXPECTED_ACCOUNT_PARAMETER: PublicApiHeader = {
  name: CLOUD_REQUEST_HEADER.expectedPrincipalId,
  description:
    'The `id` from `GET /v1/me` of the account you expect the credential to belong to. If it belongs to another account, the request returns `409` and nothing runs. Cloud only.',
};

export const APP_VERSION_PARAMETERS: readonly PublicApiHeader[] = [
  {
    name: CLOUD_REQUEST_HEADER.appVersion,
    description:
      'The OpenKnowledge app version making the change. A version below the minimum returns `409` `client-outdated`. Leave it out unless you are an OpenKnowledge app. Cloud only.',
  },
  {
    name: CLIENT_VERSION_HEADER.runtime,
    description: `The OpenKnowledge client version making the change. Checked against the same minimum when \`${CLOUD_REQUEST_HEADER.appVersion}\` is absent. Leave it out unless you are an OpenKnowledge app. Cloud only.`,
  },
];

export const TRACKING_PARAMETERS: readonly PublicApiHeader[] = [
  {
    name: 'x-request-id',
    description:
      'Your ID for this request. Most responses return it. Use 1 to 128 letters, digits, `.`, `_` or `-`. Any other value is replaced with a generated ID.',
  },
  {
    name: 'traceparent',
    description:
      'A [W3C trace context](https://www.w3.org/TR/trace-context/) value that links this request to your trace.',
  },
];

export const LOCAL_TRACKING_PARAMETERS: readonly PublicApiHeader[] = [
  ...TRACKING_PARAMETERS,
  {
    name: 'tracestate',
    description:
      'The [W3C trace state](https://www.w3.org/TR/trace-context/#tracestate-header) that goes with `traceparent`. Ignored without it.',
  },
];

export function withSessionHeaders(parameters: readonly unknown[]): unknown[] {
  const names = new Set((parameters as { name?: string }[]).map(({ name }) => name));
  return [
    ...parameters,
    ...NO_CREDIT_SESSION_HEADERS.filter(({ name }) => !names.has(name)).map(headerParameter),
  ];
}

export const DOCUMENT_IF_MATCH_HEADER: PublicApiHeader = {
  name: 'If-Match',
  description:
    'Send the current quoted `etag` from the document content, a list of acceptable tags or `*` for any existing document. A stale tag returns `412`.',
};

export const VERSION_IF_MATCH_HEADER: PublicApiHeader = {
  name: 'If-Match',
  description:
    'Send the current quoted `etag`, a list of acceptable tags or `*` for any existing target. The required `ifMatch` field still applies. Both conditions must pass.',
};

export function ifMatchParameter() {
  return headerParameter({
    name: 'If-Match',
    description:
      'Use `*` to require an existing target. A quoted tag or list can match only a strong HTTP `ETag` for this resource. Without one, only `*` can match. A failed condition returns `412`.',
  });
}

export const REQUEST_HEADERS_GUIDE = [
  'Each operation lists the headers it uses and marks the ones it requires. See [Authentication](#tag/authentication) for when you need `Authorization`. Send `Content-Type` with any request body.',
  [
    '| Header | Purpose |',
    '| --- | --- |',
    '| `Authorization` | Your access token. Local brain servers don’t need one. |',
    '| `Content-Type` | The format of the request body. |',
    `| \`${CONNECTION_TYPE_HEADER}\` | How the client connected. An unlisted value returns \`400\`. |`,
    `| \`${SESSION_ID_HEADER}\` | Groups an agent’s edits into one session. |`,
    `| \`${SESSION_NAME_HEADER}\` | The agent’s display name. |`,
    `| \`${CLOUD_REQUEST_HEADER.expectedPrincipalId}\` | Refuses the request if the credential belongs to another account. |`,
    '| `openknowledge-brain-id` | Local servers only. Refuses the request if the server holds another brain. |',
    '| `x-request-id` | Your ID for the request. |',
    '| `traceparent` | Links the request to your trace. |',
    '| `tracestate` | Local servers only. Adds trace details to `traceparent`. Cloud requests accept it but don’t use it. |',
    '| `baggage` | Accepted but not used. |',
    '| `If-Match` | Requires an existing target (`*`) or a matching strong tag. A failed condition returns `412`. |',
    '| `If-None-Match` | Skips a download or read that has not changed. |',
    '| `Range`, `If-Range` | Downloads part of a file. |',
    `| \`${ASSET_DELIVERY_HEADER}\` | Downloads the file directly instead of following a redirect. |`,
    '| `Content-Length` | The size of the bytes you send. Required for file uploads. |',
    `| \`${CLOUD_REQUEST_HEADER.assetSha256}\` | The SHA-256 of the bytes you send. Required for file uploads. |`,
    `| \`${FOLDER_SYNC_IDENTITY_HEADER.protocol}\`, \`${FOLDER_SYNC_IDENTITY_HEADER.binding}\` | Identify the OpenKnowledge folder sync client and its folder. OpenKnowledge Desktop stages and publishes files by syncing the connected folder. With enforcement enabled, a missing or malformed binding returns \`409\` \`UPGRADE_REQUIRED\`; an outdated or unknown binding returns \`409\` \`FOLDER_SYNC_BINDING_NOT_CURRENT\`. Check \`folderSyncRefusal\` for details. |`,
    `| \`${CLOUD_REQUEST_HEADER.appVersion}\` | The OpenKnowledge app’s version. Outdated apps can’t make changes. |`,
    `| \`${CLIENT_VERSION_HEADER.runtime}\` | The OpenKnowledge client’s version, used when the app version is absent. |`,
    `| \`${CLIENT_VERSION_HEADER.protocol}\` | Sent by OpenKnowledge clients. The API accepts it but doesn’t use it. |`,
    '| `Accept` | MCP endpoints require `application/json, text/event-stream`. |',
    '| `MCP-Protocol-Version`, `Mcp-Method` | MCP endpoints only. The MCP version and the method in the request body. Required from version `2026-07-28`. |',
    '| `Mcp-Name` | MCP endpoints only. The tool, prompt or resource in the request body. Required from version `2026-07-28` when the method names one. |',
    '| `mcp-session-id` | MCP endpoints only, in MCP versions before `2026-07-28`. Return the value the server gave you when you connected. |',
  ].join('\n'),
  'Use the tag listed by the operation. A download tag identifies file contents. A tag from another resource cannot protect an edit. If an operation has no tag, only `*` can match. Keep sending any required `ifMatch` field in the body or query. Both conditions must pass.',
  'The API ignores the `Idempotency-Key` header. Where supported, send `idempotencyKey` in the body.',
].join('\n\n');
