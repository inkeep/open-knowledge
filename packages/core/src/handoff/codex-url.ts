import type { HandoffPayload } from './types.ts';

/**
 * The precedent #native-handoff-payload invariant ("agent grounds via OK MCP, not native attach") is preserved by
 * virtue of the URL never carrying file content / a `file=` attach param — the prompt is a short
 * directive only.
 */
export function buildCodexUrl(payload: HandoffPayload): string {
  const params = [
    payload.prompt === '' ? null : `prompt=${encodeURIComponent(payload.prompt)}`,
    payload.projectDir === '' ? null : `path=${encodeURIComponent(payload.projectDir)}`,
  ].filter((param) => param !== null);
  return params.length === 0 ? 'codex://new' : `codex://new?${params.join('&')}`;
}
