import { execFile } from 'node:child_process';
import { withHiddenWindowsConsole } from '@inkeep/openknowledge-server';
import { withoutOwnRelease } from './own-release-env.ts';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional rejection of control characters in URL launcher input
const UNSAFE_URL_CHARS_RE = /[\u0000-\u0020\u007F-\u009F"'`\\&|<>^()$;{}[\]*?!~]/;

function rejectUrl(url: string, reason: string): void {
  console.warn(`Could not auto-open browser (${reason}); visit ${url} manually`);
}

export function openBrowser(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    rejectUrl(url, 'invalid URL');
    return;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    rejectUrl(url, `unsupported scheme '${parsed.protocol}'`);
    return;
  }
  if (UNSAFE_URL_CHARS_RE.test(url)) {
    rejectUrl(url, 'URL contains unsafe characters');
    return;
  }

  launchUrl(url, {}, (err) => {
    if (err) console.warn(`Could not auto-open browser (${err.message}); visit ${url} manually`);
  });
}

export function launchUrl(
  url: string,
  options: { readonly background?: boolean; readonly env?: NodeJS.ProcessEnv },
  onDone: (err: Error | null) => void,
): void {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    void launchWithXdgOpen(url, options.env ?? process.env).then((launched) =>
      onDone(launched ? null : new Error('xdg-open could not open the link')),
    );
    return;
  }
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args =
    process.platform === 'win32'
      ? ['/c', 'start', '', url]
      : process.platform === 'darwin' && options.background
        ? ['-g', url]
        : [url];
  execFile(
    cmd,
    args,
    withHiddenWindowsConsole({ env: withoutOwnRelease(options.env ?? process.env) }),
    onDone,
  );
}

export async function launchWithXdgOpen(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const { spawnDetachedScrubbedAndWait } = await import('./detached-spawn.ts');
  const outcome = await spawnDetachedScrubbedAndWait('xdg-open', [url], {
    env,
    timeoutMs: 5_000,
    observeExitWithinSpawnBudget: true,
  });
  return outcome.ok;
}
