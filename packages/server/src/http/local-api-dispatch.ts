type LocalApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

interface LocalApiRequestOptions {
  body?: string | Uint8Array;
  contentType?: string;
}

interface LocalApiResult {
  status: number;
  bodyText: string;
}

export type LocalApiDispatch = (
  method: LocalApiMethod,
  pathWithQuery: string,
  options?: LocalApiRequestOptions,
) => Promise<LocalApiResult | null>;
