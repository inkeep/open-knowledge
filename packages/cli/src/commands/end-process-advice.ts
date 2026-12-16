import { stopProcessCommand } from '@inkeep/openknowledge-server/cli-support';

export function confirmBeforeEnding(pid: number): string {
  return `Before ending process ${pid} yourself, confirm that it is an OpenKnowledge server.`;
}

export function endProcessAdvice(pid: number): string {
  return `${confirmBeforeEnding(pid)} Then run: \`${stopProcessCommand(pid)}\`.`;
}
