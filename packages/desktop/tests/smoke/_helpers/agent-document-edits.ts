import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';

export interface AgentEditIdentity {
  readonly agentId: string;
  readonly agentName: string;
}

export interface DocumentWrite {
  readonly path: string;
  readonly content: string;
  readonly mode: 'append' | 'prepend' | 'replace';
}

export interface DocumentPatch {
  readonly documentId: string;
  readonly find: string;
  readonly replace: string;
}

const LookedUpDocumentSchema = z.object({ id: z.string() });

const ServedDocumentSchema = z.object({ document: LookedUpDocumentSchema });

const cliHeaders = { [CONNECTION_TYPE_HEADER]: 'cli' };

function postDocumentEdit(
  url: string,
  body: Record<string, unknown>,
  identity: AgentEditIdentity,
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      ...cliHeaders,
      'content-type': 'application/json',
      [SESSION_ID_HEADER]: identity.agentId,
      [SESSION_NAME_HEADER]: identity.agentName,
    },
    body: JSON.stringify(body),
  });
}

export async function documentIdAt(origin: string, path: string): Promise<string> {
  const response = await fetch(
    `${origin}/v1/brains/local/documents/lookup?path=${encodeURIComponent(path)}`,
    { headers: cliHeaders },
  );
  if (!response.ok)
    throw new Error(`Looking up ${path} failed: ${response.status} ${await response.text()}`);
  return LookedUpDocumentSchema.parse(await response.json()).id;
}

export async function writeDocumentAsAgent(
  origin: string,
  { path, content, mode }: DocumentWrite,
  identity: AgentEditIdentity,
): Promise<Response> {
  const documents = `${origin}/v1/brains/local/documents`;
  const lookup = () =>
    fetch(`${documents}/content?path=${encodeURIComponent(path)}`, { headers: cliHeaders });
  let found = await lookup();
  if (found.status === 404) {
    const created = await postDocumentEdit(documents, { path }, identity);
    if (created.status === 409) found = await lookup();
    else if (created.status === 201) found = created;
    else return created;
  }
  if (!found.ok) return found;
  const { id } = ServedDocumentSchema.parse(await found.json()).document;
  return postDocumentEdit(
    `${documents}/${encodeURIComponent(id)}/content/write`,
    { content, mode },
    identity,
  );
}

export function patchDocumentAsAgent(
  origin: string,
  { documentId, find, replace }: DocumentPatch,
  identity: AgentEditIdentity,
): Promise<Response> {
  return postDocumentEdit(
    `${origin}/v1/brains/local/documents/${encodeURIComponent(documentId)}/content/find-replace`,
    { find, replace },
    identity,
  );
}
