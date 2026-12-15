import type { HandoffPayload } from './types.ts';

function basename(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx < 0 ? p : p.substring(idx + 1);
}

/**
 * The precedent #native-handoff-payload invariant ("agent grounds via OK MCP, not native attach") is preserved by
 * virtue of the URL never carrying file content / a `file=` attach param — the prompt is a short
 * directive only.
 */
export function buildCursorUrl(payload: HandoffPayload): string {
  const params = [
    payload.prompt === '' ? null : `text=${encodeURIComponent(encodeURIComponent(payload.prompt))}`,
    payload.projectDir === ''
      ? null
      : `workspace=${encodeURIComponent(basename(payload.projectDir))}`,
    'mode=agent',
  ].filter((param) => param !== null);
  return `cursor://anysphere.cursor-deeplink/prompt?${params.join('&')}`;
}
