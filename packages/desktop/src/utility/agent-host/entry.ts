import { randomBytes } from 'node:crypto';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import {
  acpModelsBody,
  createAcpHarnessAvailabilityProbe,
  getLogger,
  loggerFactory,
  startAgentHostServer,
  testAgentsFileFromEnv,
} from '@inkeep/openknowledge-server';
import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import { createAgentBrains } from './brains.ts';
import { receiveAgentHostMessages } from './host-messages.ts';

interface ParentPort {
  on(event: 'message', listener: (event: { data: AgentHostIncoming }) => void): void;
  postMessage(message: AgentHostOutgoing): void;
}

export const CHATS_REPORT_SETTLE_MS = 500;

export async function runAgentHost(parentPort: ParentPort, globalDir = openKnowledgeUserHomeDir()) {
  let reported = '[]';
  let reportDue = false;
  const reportChats = () => {
    reportDue = false;
    void brains.chats().then((chats) => {
      const next = JSON.stringify(chats);
      if (next === reported) return;
      reported = next;
      parentPort.postMessage({ type: 'chats', chats });
    });
  };
  const brains = createAgentBrains(
    globalDir,
    (key) => parentPort.postMessage({ type: 'thread-started', key }),
    undefined,
    {},
    testAgentsFileFromEnv(process.env, (message) =>
      getLogger('agent-host').warn({ reason: 'outside-test-sandbox' }, message),
    ),
    () => {
      if (reportDue) return;
      reportDue = true;
      setTimeout(reportChats, CHATS_REPORT_SETTLE_MS);
    },
  );
  const acpHarnessAvailability = createAcpHarnessAvailabilityProbe();
  const token = randomBytes(24).toString('base64url');
  const receive = receiveAgentHostMessages(brains, (message) => parentPort.postMessage(message));
  parentPort.on('message', ({ data }) => receive(data));
  const server = await startAgentHostServer({
    token,
    log: brains.log,
    manager: (key) => brains.manager(key),
    catalog: () => brains.catalog(acpHarnessAvailability),
    models: (agentId) => acpModelsBody(agentId, { acpHarnessAvailability, log: brains.log }),
  });
  parentPort.postMessage({ type: 'ready', url: server.url, token });
  const stop = () => {
    void Promise.allSettled([server.close(), brains.close()]).finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (port) {
  excludeWorkingDirectoryFromProgramLookup();
  loggerFactory.configure({ pinoConfig: { consoleFormat: 'json' } });
  void runAgentHost(port);
}
