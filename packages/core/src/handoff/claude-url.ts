import type { HandoffPayload } from './types.ts';

/**
 * The precedent #native-handoff-payload invariant ("agent grounds via OK MCP, not native attach") is preserved by
 * virtue of the URL never carrying file content / `file=` attach param — the prompt is a short
 * directive only.
 */
export function buildClaudeUrl(payload: HandoffPayload): string {
  const params = [
    payload.prompt === '' ? null : `q=${encodeURIComponent(payload.prompt)}`,
    payload.projectDir === '' ? null : `folder=${encodeURIComponent(payload.projectDir)}`,
  ].filter((param) => param !== null);
  return params.length === 0 ? 'claude://code/new' : `claude://code/new?${params.join('&')}`;
}
