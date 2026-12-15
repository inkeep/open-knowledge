import { dirname } from 'node:path';
import type { TerminalCli, TerminalScratchNote } from '@inkeep/openknowledge-core';
import type { OkPtyCreateReason } from '@inkeep/openknowledge-core/desktop-bridge';
import type { AgentBrain, AgentCliSession, TerminalSessionId } from '../shared/agent-host.ts';
import type { BrainPin } from '../shared/brain-pin.ts';
import type { AgentCliSessions } from './agent-cli-sessions.ts';
import type { AgentWindowBrain } from './agents/agent-brain.ts';
import type { TerminalRoot } from './brain-folder.ts';
import type { DesktopLogger } from './desktop-logger.ts';
import type { TerminalCreateFolders } from './terminal-manager.ts';
import { type TerminalWindowContext, terminalCreateFolders } from './terminal-window-registry.ts';

export type TerminalStartPlace = TerminalCreateFolders & {
  readonly brainPin?: BrainPin;
  readonly binDirs?: readonly string[];
  readonly codexCommand?: string;
  readonly agentSession?: AgentCliSession;
  readonly signInFile?: string;
};

export type TerminalStart =
  | { readonly ok: true; readonly place: TerminalStartPlace }
  | { readonly ok: false; readonly reason: OkPtyCreateReason };

export interface TerminalStartRequest {
  readonly editorRoot: TerminalRoot | null;
  readonly terminalWindow: TerminalWindowContext | undefined;
  readonly launchCli: TerminalCli | undefined;
  readonly launchCommandRuns: boolean;
  readonly savedCwd: () => Promise<string | undefined>;
  readonly windowBrain: AgentWindowBrain | null;
  readonly brainRoot: (brain: AgentWindowBrain) => TerminalRoot | null;
  readonly sessions: Pick<
    AgentCliSessions,
    'clearLeftovers' | 'open' | 'signIn' | 'codexCommand' | 'release'
  >;
  readonly agentSession: (
    brain: AgentWindowBrain,
    cli: TerminalCli,
    sessionId: TerminalSessionId,
  ) => Promise<string>;
  readonly brainPin: (brain: AgentWindowBrain) => BrainPin;
  readonly commandFolders: (brain: AgentWindowBrain) => Promise<readonly string[]>;
  readonly log: Pick<DesktopLogger, 'warn'>;
}

export type TerminalPlaceRequest = Pick<
  TerminalStartRequest,
  'editorRoot' | 'terminalWindow' | 'windowBrain' | 'brainRoot'
>;

interface OpenedRoot {
  readonly root: TerminalRoot;
  readonly brain: AgentWindowBrain | null;
}

function openedRoot(request: TerminalPlaceRequest): OpenedRoot | null {
  if (request.editorRoot !== null) {
    return { root: request.editorRoot, brain: request.windowBrain };
  }
  const terminalWindow = request.terminalWindow;
  if (terminalWindow === undefined) return null;
  const brain = terminalWindow.brain;
  if (brain === undefined) return { root: terminalWindow.root, brain: null };
  const root = request.brainRoot(brain);
  return root === null ? null : { root, brain };
}

export async function resolveTerminalStart(request: TerminalStartRequest): Promise<TerminalStart> {
  const opened = openedRoot(request);
  if (opened === null) return { ok: false, reason: 'no-project' };
  const shownBrain = opened.brain;
  if (opened.root.kind === 'brain-folder') {
    await leftoversCleared(request, shownBrain);
    return { ok: true, place: terminalCreateFolders(opened.root, await request.savedCwd()) };
  }
  if (request.launchCli === undefined) return pinnedShellStart(request, opened.root, shownBrain);
  const session = await agentSessionStart(request, shownBrain, request.launchCli);
  return session.ok || request.launchCommandRuns
    ? session
    : pinnedShellStart(request, opened.root, shownBrain);
}

export function agentSessionScratchNote(
  request: TerminalPlaceRequest,
  projectOf: (brain: AgentWindowBrain) => Pick<AgentBrain, 'scratchNote'>,
): TerminalScratchNote | undefined {
  const opened = openedRoot(request);
  if (opened === null || opened.root.kind === 'brain-folder') return undefined;
  const brain = opened.brain;
  if (brain === null) return undefined;
  const project = projectOf(brain);
  return { note: project.scratchNote };
}

async function pinnedShellStart(
  request: TerminalStartRequest,
  root: TerminalRoot,
  brain: AgentWindowBrain | null,
): Promise<TerminalStart> {
  await leftoversCleared(request, brain);
  const place = terminalCreateFolders(root, await request.savedCwd());
  if (brain === null) return { ok: true, place };
  return {
    ok: true,
    place: {
      ...place,
      brainPin: request.brainPin(brain),
      ...binDirsOf(await commandFoldersOf(request, brain)),
    },
  };
}

async function agentSessionStart(
  request: TerminalStartRequest,
  brain: AgentWindowBrain | null,
  cli: TerminalCli,
): Promise<TerminalStart> {
  const unavailable = { ok: false, reason: 'agent-folder-unavailable' } as const;
  let session: AgentCliSession | undefined;
  try {
    if (brain === null) {
      request.log.warn(
        { event: 'agent-terminal-folder-unavailable', cli, reason: 'no-brain' },
        'agent CLI terminal not started: the window has no brain to start a session folder for',
      );
      return unavailable;
    }
    session = await request.sessions.open(brain);
    const [cwd, signIn] = await Promise.all([
      request.agentSession(brain, cli, session.id),
      signInFileOf(request, session, brain),
    ]);
    const codexCommand =
      cli === 'codex' ? await request.sessions.codexCommand(session, brain, cwd) : undefined;
    return {
      ok: true,
      place: {
        projectRoot: null,
        cwd,
        brainPin: request.brainPin(brain),
        ...binDirsOf([
          ...(codexCommand === undefined ? [] : [dirname(codexCommand)]),
          ...(await commandFoldersOf(request, brain)),
        ]),
        ...(codexCommand === undefined ? {} : { codexCommand }),
        agentSession: session,
        ...signIn,
      },
    };
  } catch (err) {
    if (session !== undefined) request.sessions.release(session);
    request.log.warn(
      {
        event: 'agent-terminal-folder-unavailable',
        cli,
        reason: 'failed',
        terminalSessionId: session?.id,
        err,
      },
      'agent CLI terminal not started: its session folder could not be prepared',
    );
    return unavailable;
  }
}

async function signInFileOf(
  request: TerminalStartRequest,
  session: AgentCliSession,
  brain: AgentWindowBrain,
): Promise<Pick<TerminalStartPlace, 'signInFile'>> {
  try {
    const signInFile = await request.sessions.signIn(session, brain);
    return signInFile === undefined ? {} : { signInFile };
  } catch (err) {
    request.log.warn(
      { event: 'terminal-sign-in-file-unavailable', terminalSessionId: session.id, err },
      'agent CLI terminal started without a sign-in file: it could not be written',
    );
    return {};
  }
}

async function commandFoldersOf(
  request: TerminalStartRequest,
  brain: AgentWindowBrain,
): Promise<readonly string[]> {
  try {
    return await request.commandFolders(brain);
  } catch (err) {
    request.log.warn(
      { event: 'terminal-command-folder-unavailable', err },
      'terminal started without the command folder on PATH: it could not be prepared',
    );
    return [];
  }
}

function binDirsOf(binDirs: readonly string[]): Pick<TerminalStartPlace, 'binDirs'> {
  return binDirs.length === 0 ? {} : { binDirs };
}

async function leftoversCleared(
  request: TerminalStartRequest,
  brain: AgentWindowBrain | null,
): Promise<void> {
  if (brain !== null) await request.sessions.clearLeftovers(brain);
}
