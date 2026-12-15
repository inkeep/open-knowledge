import {
  CONNECTION_TYPE_HEADER,
  type ConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import { cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { currentErrorName, withUnlistedCodeNote } from '../shared/previous-names.ts';
import { FederatedBrainError } from './errors.ts';
import { forwardToolCall, toolError } from './forward.ts';
import type { FederatedBrain, ForwardedAgentIdentity } from './types.ts';

export function cloudBrain(qualified: string): FederatedBrain {
  const slash = qualified.indexOf('/');
  return {
    id: `cloud:${qualified}`,
    scope: qualified.slice(0, slash),
    name: qualified.slice(slash + 1),
  };
}

const LIST_UNREADABLE = 'The Cloud brain list could not be read.';
const LIST_NEXT = 'Retry after checking OpenKnowledge Cloud.';
const LIST_STATED = /\b(brain|project) list could not be read\b/i;

function listFailureMessage(said: unknown): string {
  const relayed = typeof said === 'string' ? said.trim() : '';
  if (relayed === '') return `${LIST_UNREADABLE} ${LIST_NEXT}`;
  return LIST_STATED.test(relayed) ? relayed : `${LIST_UNREADABLE} ${relayed}`;
}

export function parseCloudBrains(
  result: CallToolResult,
  options: { readonly strict?: boolean } = {},
): {
  readonly projects: FederatedBrain[];
  readonly byProjectId: Map<string, FederatedBrain>;
} {
  const raw = result.structuredContent;
  const content =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const error = content?.error;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    throw new FederatedBrainError({
      code: currentErrorName(error.code, 'internal'),
      message: withUnlistedCodeNote(
        listFailureMessage('message' in error ? error.message : undefined),
        error.code,
      ),
      retryable: 'retryable' in error && error.retryable === true,
      ...('status' in error && typeof error.status === 'number' ? { status: error.status } : {}),
    });
  }
  if (!Array.isArray(content?.brains))
    throw new FederatedBrainError({
      code: 'api-unreadable',
      message: 'Cloud returned an invalid brain list. Tell the user rather than retrying.',
      retryable: false,
    });
  const byBrainId = new Map<string, FederatedBrain>();
  const projects = content.brains.flatMap((entry: unknown) => {
    if (
      options.strict &&
      (typeof entry !== 'object' ||
        entry === null ||
        !('id' in entry) ||
        typeof entry.id !== 'string' ||
        entry.id.length === 0 ||
        !('qualifiedName' in entry) ||
        typeof entry.qualifiedName !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(
          entry.qualifiedName,
        ))
    )
      throw new FederatedBrainError({
        code: 'api-unreadable',
        message: 'Cloud returned an invalid brain list. Tell the user rather than retrying.',
        retryable: false,
      });
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('qualifiedName' in entry) ||
      typeof entry.qualifiedName !== 'string'
    )
      return [];
    const qualified = entry.qualifiedName;
    const slash = qualified.indexOf('/');
    if (slash <= 0) return [];
    if (!('id' in entry) || typeof entry.id !== 'string') return [cloudBrain(qualified)];
    const project = {
      ...cloudBrain(qualified),
      projectId: entry.id,
      ...('displayName' in entry && typeof entry.displayName === 'string'
        ? { displayName: entry.displayName }
        : {}),
      ...('description' in entry &&
      typeof entry.description === 'string' &&
      entry.description !== ''
        ? { description: entry.description }
        : {}),
      ...('url' in entry && typeof entry.url === 'string' ? { url: entry.url } : {}),
    };
    byBrainId.set(entry.id, project);
    return [project];
  });
  return { projects, byProjectId: byBrainId };
}

export function requestCloudBrainList(
  send: (request: Request) => Promise<Response>,
  credential: { readonly resource: string; readonly token: string },
  connectionType: ConnectionType,
  signal: AbortSignal,
  {
    boundedErrors = false,
    refusedMessage = `Cloud refused this computer’s sign-in (HTTP 401). Open ${currentDesktopProduct().productName} and sign in, then retry.`,
    updateAdvice,
    identity,
  }: {
    readonly boundedErrors?: boolean;
    readonly refusedMessage?: string;
    readonly updateAdvice?: string;
    readonly identity?: ForwardedAgentIdentity;
  } = {},
) {
  const unavailable = () => toolError('cloud-unavailable', `${LIST_UNREADABLE} ${LIST_NEXT}`, true);
  return forwardToolCall(
    send,
    cloudMcpUrl(credential.resource),
    { authorization: `Bearer ${credential.token}`, [CONNECTION_TYPE_HEADER]: connectionType },
    {
      tool: 'brains',
      readOnly: true,
      arguments: {},
      client: undefined,
      signal,
      ...(identity === undefined ? {} : { identity }),
    },
    unavailable,
    boundedErrors ? () => toolError('cloud-sign-in-refused', refusedMessage, true) : unavailable,
    { boundedErrors, updateAdvice },
  );
}
