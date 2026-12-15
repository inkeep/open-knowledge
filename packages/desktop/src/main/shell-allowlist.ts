import { isIdeNavigationLink } from '@inkeep/openknowledge-core/utils/link-targets';

export const ALLOWED_SCHEMES: ReadonlySet<string> = new Set([
  'https:',
  'http:',
  'mailto:',
  'openknowledge:',

  /** Claude Desktop hand-off links; the agent grounds via OK MCP (precedent #native-handoff-payload). */
  'claude:',

  /** ChatGPT desktop (Codex) hand-off links; the agent grounds via OK MCP (precedent #native-handoff-payload). */
  'codex:',

  /** Cursor hand-off links; the agent grounds via OK MCP (precedent #native-handoff-payload). */
  'cursor:',
]);

interface AllowlistResult {
  ok: boolean;
  reason?: string;
}

export function checkOutboundUrl(url: string): AllowlistResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol) && !isIdeNavigationLink(url)) {
    return { ok: false, reason: `scheme-not-allowed: ${parsed.protocol}` };
  }
  return { ok: true };
}

const BLOCKED = 'shell.openExternal blocked: ';

export function openExternalFailureReason(err: unknown): string {
  if (err instanceof Error && err.message.startsWith(BLOCKED)) {
    return `blocked: ${err.message.slice(BLOCKED.length).split(':')[0]}`;
  }
  return 'not-opened';
}

export function handleShellOpenExternal(deps: {
  openExternal: (url: string) => Promise<void>;
}): (url: string) => Promise<void> {
  return async (url: string) => {
    const check = checkOutboundUrl(url);
    if (!check.ok) {
      throw new Error(`${BLOCKED}${check.reason}`);
    }
    await deps.openExternal(url);
  };
}
