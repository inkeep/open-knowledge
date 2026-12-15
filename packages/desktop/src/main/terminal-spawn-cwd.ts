import { stat } from 'node:fs/promises';
import { isInTerminalSessionsFolder } from './agents/agent-brain.ts';
import { normalizeTerminalCwd } from './state-store.ts';

export interface TerminalSpawnCwdOptions {
  readonly home: string;
  readonly warn?: (rejection: { event: 'terminal-spawn-cwd-rejected'; code: string }) => void;
}

export async function resolveTerminalSpawnCwd(
  requested: unknown,
  { home, warn }: TerminalSpawnCwdOptions,
): Promise<string | undefined> {
  if (requested === undefined) return undefined;
  const cwd = normalizeTerminalCwd(requested);
  if (cwd === undefined) {
    warn?.({ event: 'terminal-spawn-cwd-rejected', code: 'not-absolute' });
    return undefined;
  }
  if (isInTerminalSessionsFolder(cwd, home)) return undefined;
  try {
    if ((await stat(cwd)).isDirectory()) return cwd;
    warn?.({ event: 'terminal-spawn-cwd-rejected', code: 'not-a-directory' });
  } catch (error) {
    warn?.({
      event: 'terminal-spawn-cwd-rejected',
      code: (error as NodeJS.ErrnoException | null)?.code ?? 'unknown',
    });
  }
  return undefined;
}
