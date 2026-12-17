import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { probeOwnManagedEditorMcpEntry } from '@inkeep/openknowledge';
import { currentMcpServerName, OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import { CLOUD_SIGN_IN_FILE_ENV } from '@inkeep/openknowledge-core/cloud-token-client';
import type { CodexMcpServer } from '@inkeep/openknowledge-server';
import {
  type AgentBrain,
  type AgentCliSession,
  isTerminalSessionId,
  mintTerminalSessionId,
  type TerminalSessionId,
  terminalSessionFolder,
  terminalSessionsFolder,
} from '../shared/agent-host.ts';
import {
  createThreadSignIns,
  sandboxWholeHosts,
  sweepThreadSignIns,
  type ThreadSignIns,
} from '../utility/agent-host/thread-sign-in.ts';
import type { AgentWindowBrain } from './agents/agent-brain.ts';
import { writeCodexSessionCommand } from './codex-session-command.ts';
import type { DesktopLogger } from './desktop-logger.ts';
import type { TerminalSessionEnd } from './terminal-manager.ts';

type SignInWriterDeps = Pick<
  Parameters<typeof createThreadSignIns>[1],
  'root' | 'requestToken' | 'launchWaitMs'
>;

export interface AgentCliSessionsDeps {
  readonly platform: NodeJS.Platform;
  readonly stateDirOf: (brain: AgentWindowBrain) => string;
  readonly resourceOf: (brain: AgentWindowBrain) => string | undefined;
  readonly mcpOf: (brain: AgentWindowBrain) => AgentBrain['mcp'];
  readonly signIn: SignInWriterDeps & { readonly prefix: string };
  readonly log: Pick<DesktopLogger, 'warn'>;
}

export interface AgentCliSessions {
  clearLeftovers(brain: AgentWindowBrain): Promise<void>;
  open(brain: AgentWindowBrain): Promise<AgentCliSession>;
  signIn(session: AgentCliSession, brain: AgentWindowBrain): Promise<string | undefined>;
  codexCommand(
    session: AgentCliSession,
    brain: AgentWindowBrain,
    workingFolder: string,
  ): Promise<string>;
  release(session: AgentCliSession): void;
  ended(end: TerminalSessionEnd): void;
  // STOP: call only once every terminal has ended and no window is left to start one; it removes every sign-in file still held, a running terminal's included.
  endSignInsAtQuit(): void;
  settled(): Promise<void>;
}

function pinnedMcpServer(mcp: AgentBrain['mcp']): CodexMcpServer {
  return {
    name: currentMcpServerName(),
    command: mcp.command,
    args: mcp.args,
    env: { [OK_HOSTED_AGENT_ENV]: '1' },
  };
}

export function createAgentCliSessions(deps: AgentCliSessionsDeps): AgentCliSessions {
  const { resourceOf } = deps;
  const { prefix, ...writerDeps } = deps.signIn;
  const sweeps = new Map<string, Promise<void>>();
  const removals = new Set<Promise<void>>();
  const signIns = new Map<TerminalSessionId, ThreadSignIns>();
  let signInSweep: Promise<void> | undefined;

  const track = (removal: Promise<void>): void => {
    removals.add(removal);
    void removal.finally(() => removals.delete(removal));
  };

  const stopSignIn = (session: AgentCliSession): void => {
    signIns.get(session.id)?.stopRefreshing(session.id);
    signIns.delete(session.id);
  };

  const endSignIn = (id: TerminalSessionId): void => {
    const writer = signIns.get(id);
    if (writer === undefined) return;
    signIns.delete(id);
    track(
      writer.end(id).catch((err: unknown) => {
        deps.log.warn(
          { event: 'terminal-sign-in-file-not-removed', terminalSessionId: id, err },
          'terminal sign-in folder could not be removed; the first sign-in file of the next app run removes it',
        );
      }),
    );
  };

  const removeFolder = (folder: string, terminalSessionId: string, cause: string): Promise<void> =>
    rm(folder, { recursive: true, force: true }).catch((err: unknown) => {
      deps.log.warn(
        { event: 'terminal-session-folder-not-removed', terminalSessionId, cause, folder, err },
        'terminal session folder could not be removed; the next sweep of its brain removes it',
      );
    });

  const remove = (session: AgentCliSession, cause: string): void => {
    track(removeFolder(session.folder, session.id, cause));
  };

  const sweep = async (sessionsFolder: string): Promise<void> => {
    const names = await readdir(sessionsFolder).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT')
        deps.log.warn(
          { event: 'terminal-session-leftovers-unread', folder: sessionsFolder, err },
          'leftover terminal session folders could not be listed; they stay until a later app run',
        );
      return [];
    });
    await Promise.all(
      names
        .filter(isTerminalSessionId)
        .map((name) => removeFolder(join(sessionsFolder, name), name, 'leftover')),
    );
  };

  const clearLeftovers = (brain: AgentWindowBrain): Promise<void> => {
    const sessionsFolder = terminalSessionsFolder({ stateDir: deps.stateDirOf(brain) });
    const swept = sweeps.get(sessionsFolder) ?? sweep(sessionsFolder);
    sweeps.set(sessionsFolder, swept);
    return swept;
  };

  return {
    clearLeftovers,
    async open(brain) {
      await clearLeftovers(brain);
      const id = mintTerminalSessionId();
      return { id, folder: terminalSessionFolder({ stateDir: deps.stateDirOf(brain) }, id) };
    },
    async signIn(session, brain) {
      const resource = resourceOf(brain);
      if (resource === undefined) return undefined;
      const writer = createThreadSignIns(() => resource, {
        ...writerDeps,
        prefix,
        onIssue: ({ threadId, ...issue }) =>
          deps.log.warn(
            { event: 'terminal-sign-in-file-issue', terminalSessionId: threadId, ...issue },
            'terminal sign-in file not kept fresh',
          ),
      });
      signIns.set(session.id, writer);
      signInSweep ??= sweepThreadSignIns(prefix, writerDeps.root);
      await signInSweep;
      if (signIns.get(session.id) !== writer) return undefined;
      return (await writer.threadEnv(session.id))[CLOUD_SIGN_IN_FILE_ENV];
    },
    async codexCommand(session, brain, workingFolder) {
      const loadsOkMcp = (await probeOwnManagedEditorMcpEntry('codex', workingFolder)) !== null;
      return writeCodexSessionCommand({
        platform: deps.platform,
        sessionFolder: session.folder,
        allowedHosts: sandboxWholeHosts(resourceOf(brain)),
        ...(loadsOkMcp ? {} : { mcpServer: pinnedMcpServer(deps.mcpOf(brain)) }),
      });
    },
    release(session) {
      endSignIn(session.id);
      remove(session, 'never-started');
    },
    ended(end) {
      if (end.agentSession === undefined) return;
      if (end.shellEnd === 'assumed') {
        stopSignIn(end.agentSession);
        deps.log.warn(
          {
            event: 'terminal-session-folder-kept',
            terminalSessionId: end.agentSession.id,
            folder: end.agentSession.folder,
          },
          'terminal session folder kept: its shell was not seen to end; the next app run removes it',
        );
        return;
      }
      endSignIn(end.agentSession.id);
      remove(end.agentSession, 'terminal-ended');
    },
    endSignInsAtQuit() {
      for (const id of signIns.keys()) endSignIn(id);
    },
    async settled() {
      await Promise.all(removals);
    },
  };
}
