import type {
  OkMenuDispatchResult,
  OkMenuRendererSnapshot,
  OkSpellingLanguagesQueryResult,
} from '@inkeep/openknowledge-core/desktop-bridge';

export function asMenuRendererSnapshot(
  result: OkMenuDispatchResult,
): OkMenuRendererSnapshot | undefined {
  if (result == null || 'kind' in result) return undefined;
  return result;
}

export function asSpellingLanguagesQueryResult(
  result: OkMenuDispatchResult,
): OkSpellingLanguagesQueryResult {
  if (result != null && 'kind' in result && result.kind === 'spelling-languages-query') {
    return result;
  }
  const error = new Error('Spelling IPC protocol mismatch: expected spelling-languages-query');
  console.warn('[spellcheck] IPC protocol mismatch', error);
  throw error;
}
