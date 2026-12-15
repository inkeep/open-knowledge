export type SendRequest = (url: string, init: RequestInit) => Promise<Response>;

export interface DocumentWriteBody {
  readonly content: string;
  readonly mode: 'append' | 'prepend' | 'replace';
  readonly [field: string]: unknown;
}

export interface DocumentWriteInit {
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly send?: SendRequest;
  readonly create?: boolean;
}

export type DocumentAtPath =
  | { readonly found: true; readonly id: string }
  | { readonly found: false; readonly refusal: Response };

async function documentIdOf(response: Response): Promise<string> {
  const { document } = (await response.clone().json()) as { document?: { id?: unknown } };
  if (typeof document?.id !== 'string')
    throw new Error(`the answer named no document id: ${response.status}`);
  return document.id;
}

function requestParts(init: DocumentWriteInit) {
  return {
    send: init.send ?? fetch,
    headers: {
      'content-type': 'application/json',
      'openknowledge-connection-type': 'cli',
      ...init.headers,
    },
    signal: init.signal === undefined ? {} : { signal: init.signal },
  };
}

export async function documentAt(
  brainUrl: string,
  path: string,
  init: DocumentWriteInit = {},
): Promise<DocumentAtPath> {
  const { send, headers, signal } = requestParts(init);
  const lookup = () =>
    send(`${brainUrl}/documents/content?${new URLSearchParams({ path })}`, {
      method: 'GET',
      headers,
      ...signal,
    });
  let found = await lookup();
  if (found.status === 404 && init.create !== false) {
    const created = await send(`${brainUrl}/documents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path, content: '' }),
      ...signal,
    });
    if (created.status === 201) found = created;
    else if (created.status !== 409) return { found: false, refusal: created };
    else {
      const raced = await lookup();
      if (!raced.ok) return { found: false, refusal: created };
      found = raced;
    }
  }
  if (!found.ok) return { found: false, refusal: found };
  return { found: true, id: await documentIdOf(found) };
}

export async function writeDocumentAt(
  brainUrl: string,
  path: string,
  body: DocumentWriteBody,
  init: DocumentWriteInit = {},
): Promise<Response> {
  const document = await documentAt(brainUrl, path, init);
  if (!document.found) return document.refusal;
  const { send, headers, signal } = requestParts(init);
  return send(`${brainUrl}/documents/${encodeURIComponent(document.id)}/content/write`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...signal,
  });
}
