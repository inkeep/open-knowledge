import { problem } from '@inkeep/openknowledge-server';

export const UNMATCHED_API_TITLE = 'API endpoint not found.';

export function unmatchedApiAnswer(method: string, path: string): Response {
  return problem(404, 'urn:openknowledge:error:not-found', UNMATCHED_API_TITLE, {
    detail: `No handler for ${method} ${path}`,
  });
}
