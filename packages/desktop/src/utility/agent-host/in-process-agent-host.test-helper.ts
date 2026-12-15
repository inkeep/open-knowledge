import type { AgentHostChild } from '../../main/agents/agent-host.ts';
import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import type { AgentBrains } from './brains.ts';
import { receiveAgentHostMessages } from './host-messages.ts';

export function inProcessAgentHost(projects: AgentBrains): AgentHostChild {
  const toMain: ((message: AgentHostOutgoing) => void)[] = [];
  const send = (message: AgentHostOutgoing) => {
    const delivered = structuredClone(message);
    for (const listener of toMain) listener(delivered);
  };
  const receive = receiveAgentHostMessages(projects, send);
  queueMicrotask(() => send({ type: 'ready', url: 'http://127.0.0.1:9', token: 'unused' }));
  return {
    on(event: 'message' | 'exit', listener: never) {
      if (event === 'message') toMain.push(listener);
    },
    postMessage: (message: AgentHostIncoming) => receive(structuredClone(message)),
    kill: () => true,
  };
}
