const LOCAL_DOCUMENTS = '/v1/brains/local/documents';

export function documentContentUrl(path: string, origin = ''): string {
  return `${origin}${LOCAL_DOCUMENTS}/content?${new URLSearchParams({ path })}`;
}

export function documentLookupUrl(path: string, origin = ''): string {
  return `${origin}${LOCAL_DOCUMENTS}/lookup?${new URLSearchParams({ path })}`;
}

export function documentHeadingsUrl(documentId: string, origin = ''): string {
  return `${origin}${LOCAL_DOCUMENTS}/${encodeURIComponent(documentId)}/headings`;
}
