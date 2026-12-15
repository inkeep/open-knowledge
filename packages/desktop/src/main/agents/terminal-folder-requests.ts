import {
  type AgentHostOutgoing,
  BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS,
} from '../../shared/agent-host.ts';

export const TERMINAL_FOLDER_TIMEOUT_MS = 3 * BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS;

type TerminalFolderAnswer = Extract<
  AgentHostOutgoing,
  { type: 'terminal-folder' | 'terminal-folder-failed' }
>;

interface TerminalFolderWait<Host> {
  readonly host: Host;
  readonly answered: PromiseWithResolvers<string>;
}

export function createTerminalFolderRequests<Host>() {
  let lastRequestId = 0;
  const waits = new Map<number, TerminalFolderWait<Host>>();

  return {
    async request(
      host: Host,
      ready: Promise<unknown>,
      send: (requestId: number) => void,
    ): Promise<string> {
      lastRequestId += 1;
      const requestId = lastRequestId;
      const answered = Promise.withResolvers<string>();
      waits.set(requestId, { host, answered });
      const timer = setTimeout(
        () =>
          answered.reject(new Error('The agent host did not prepare the terminal folder in time.')),
        TERMINAL_FOLDER_TIMEOUT_MS,
      );
      try {
        await Promise.race([ready, answered.promise]);
        send(requestId);
        return await answered.promise;
      } finally {
        clearTimeout(timer);
        waits.delete(requestId);
      }
    },
    answer(message: TerminalFolderAnswer): void {
      const wait = waits.get(message.requestId);
      if (wait === undefined) return;
      if (message.type === 'terminal-folder') wait.answered.resolve(message.folder);
      else wait.answered.reject(new Error(message.reason));
    },
    hostExited(host: Host, code: number): void {
      for (const wait of waits.values())
        if (wait.host === host)
          wait.answered.reject(
            new Error(`The agent host exited with code ${code} before it answered.`),
          );
    },
  };
}
