import { findEnclosingBrainRoot } from '@inkeep/openknowledge-server';

const BRAIN_ANCHORED_COMMANDS: ReadonlySet<string> = new Set(['start', 'mcp', 'preview', 'deinit']);

export function resolveBrainAnchor(
  commandName: string | undefined,
  cwd: string,
  findRoot: typeof findEnclosingBrainRoot = findEnclosingBrainRoot,
): string | null {
  if (commandName !== undefined && !BRAIN_ANCHORED_COMMANDS.has(commandName)) {
    return null;
  }
  const hit = findRoot(cwd);
  if (hit === null || hit.distance === 0) return null;
  return hit.rootPath;
}

let invocationCwd: string | null = null;

export function recordInvocationCwd(cwd: string | null): void {
  invocationCwd = cwd;
}

export function getInvocationCwd(): string {
  return invocationCwd ?? process.cwd();
}
