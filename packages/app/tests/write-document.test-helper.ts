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
}

async function documentIdOf(response: Response): Promise<string> {
  const { document } = (await response.clone().json()) as { document?: { id?: unknown } };
  if (typeof document?.id !== 'string')
    throw new Error(`the answer named no document id: ${response.status}`);
  return document.id;
}

export async function writeDocumentAt(
  brainUrl: string,
  path: string,
  body: DocumentWriteBody,
  init: DocumentWriteInit = {},
): Promise<Response> {
  const send = init.send ?? fetch;
  const headers = {
    'content-type': 'application/json',
    'openknowledge-connection-type': 'cli',
    ...init.headers,
  };
  const signal = init.signal === undefined ? {} : { signal: init.signal };
  const lookup = () =>
    send(`${brainUrl}/documents/content?${new URLSearchParams({ path })}`, {
      method: 'GET',
      headers,
      ...signal,
    });
  let found = await lookup();
  if (found.status === 404) {
    const created = await send(`${brainUrl}/documents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path, content: '' }),
      ...signal,
    });
    if (created.status === 201) found = created;
    else if (created.status === 409) {
      found = await lookup();
      if (!found.ok) return created;
    } else return created;
  }
  if (!found.ok) return found;
  return send(
    `${brainUrl}/documents/${encodeURIComponent(await documentIdOf(found))}/content/write`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...signal,
    },
  );
}
