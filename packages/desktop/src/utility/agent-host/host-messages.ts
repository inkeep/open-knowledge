import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import type { AgentBrains } from './brains.ts';

export function receiveAgentHostMessages(
  projects: Pick<AgentBrains, 'log' | 'register' | 'terminalSession'>,
  reply: (message: AgentHostOutgoing) => void,
): (message: AgentHostIncoming) => void {
  return (message) => {
    if (message?.type === 'register') projects.register(message.project);
    if (message?.type === 'prepare-terminal-session') {
      const { requestId, project, cli, sessionId } = message;
      void projects.terminalSession(project, cli, sessionId).then(
        (folder) => reply({ type: 'terminal-folder', requestId, folder }),
        (err: unknown) => {
          projects.log.warn(
            {
              event: 'terminal-folder-failed',
              err,
              brainKey: project.key,
              cli,
              terminalSessionId: sessionId,
            },
            'terminal session folder could not be prepared',
          );
          reply({
            type: 'terminal-folder-failed',
            requestId,
            reason: err instanceof Error ? err.message : String(err),
          });
        },
      );
    }
  };
}
