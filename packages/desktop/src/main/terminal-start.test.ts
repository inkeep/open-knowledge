import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TerminalCli } from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { removeTempDirBestEffort } from '../../tests/support/temp-dir-cleanup.test-helper.ts';
import {
  type AgentCliSession,
  mintTerminalSessionId,
  type TerminalSessionId,
} from '../shared/agent-host.ts';
import { createAgentCliSessions } from './agent-cli-sessions.ts';
import type { AgentWindowBrain } from './agents/agent-brain.ts';
import type { TerminalRoot } from './brain-folder.ts';
import { resolveTerminalStart, type TerminalStartRequest } from './terminal-start.ts';
import type { TerminalWindowContext } from './terminal-window-registry.ts';

const HOME: TerminalRoot = { kind: 'home', folder: '/Users/me' };
const BRAIN_FOLDER: TerminalRoot = { kind: 'brain-folder', folder: '/Users/me/brain' };

function cloudBrain(brainId: string, name: string): AgentWindowBrain {
  return {
    identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: brainId },
    name,
    folder: null,
    cloudOrigin: 'https://cloud.example',
  };
}

const TEAM_NOTES = cloudBrain('brn_1', 'Team Notes');
const RECIPES = cloudBrain('brn_2', 'Recipes');

function sessionFolderOf(brain: AgentWindowBrain, sessionId: TerminalSessionId): string {
  const { identity } = brain;
  if (identity.kind !== 'cloud') throw new Error('expected a Cloud brain');
  return `/Users/me/.openknowledge/agent-sessions/workspaces/${identity.workspaceId}/${identity.projectId}/terminal-sessions/${sessionId}/scratch`;
}

interface PreparedSession {
  readonly brain: AgentWindowBrain;
  readonly cli: TerminalCli;
  readonly sessionId: TerminalSessionId;
}

function agentHostStandIn() {
  const prepared: PreparedSession[] = [];
  return {
    prepared,
    agentSession: async (
      brain: AgentWindowBrain,
      cli: TerminalCli,
      sessionId: TerminalSessionId,
    ) => {
      prepared.push({ brain, cli, sessionId });
      return sessionFolderOf(brain, sessionId);
    },
  };
}

function sessionOf(brain: AgentWindowBrain, sessionId: TerminalSessionId): AgentCliSession {
  return { id: sessionId, folder: dirname(sessionFolderOf(brain, sessionId)) };
}

function sessionsStandIn(
  clearLeftovers: (brain: AgentWindowBrain) => Promise<void> = async () => {},
): TerminalStartRequest['sessions'] {
  return {
    clearLeftovers,
    open: async (brain) => {
      await clearLeftovers(brain);
      return sessionOf(brain, mintTerminalSessionId());
    },
    signIn: async () => undefined,
    codexCommand: async (session) => join(session.folder, 'bin', 'codex'),
    release: () => {},
  };
}

function onlySession(prepared: readonly PreparedSession[]): PreparedSession {
  expect(prepared).toHaveLength(1);
  const [session] = prepared;
  if (session === undefined) throw new Error('no session was prepared');
  return session;
}

function pinOf(brain: AgentWindowBrain) {
  const { identity } = brain;
  if (identity.kind !== 'cloud') throw new Error('expected a Cloud brain');
  return { OK_BRAIN_ID: identity.projectId };
}

const brainFolderWindow: TerminalWindowContext = { root: BRAIN_FOLDER, projectName: 'brain' };
const homeWindow: TerminalWindowContext = {
  root: HOME,
  projectName: 'Team Notes',
  brain: TEAM_NOTES,
};

function startOf(
  request: Partial<TerminalStartRequest> & Pick<TerminalStartRequest, 'launchCli'>,
  savedCwd?: string,
) {
  return resolveTerminalStart({
    editorRoot: null,
    terminalWindow: undefined,
    launchCommandRuns: true,
    savedCwd: async () => savedCwd,
    windowBrain: TEAM_NOTES,
    brainRoot: () => HOME,
    sessions: sessionsStandIn(),
    agentSession: agentHostStandIn().agentSession,
    brainPin: pinOf,
    commandFolders: async () => [],
    log: { warn: () => {} },
    ...request,
  });
}

const CLIS: readonly (TerminalCli | undefined)[] = [undefined, 'claude'];

describe('where a terminal create request starts', () => {
  test('an editor window with a brain folder starts shells and agent CLIs there, unpinned, with no session folder, and a saved folder wins', async () => {
    const host = agentHostStandIn();
    for (const launchCli of CLIS) {
      expect(
        await startOf({ editorRoot: BRAIN_FOLDER, launchCli, agentSession: host.agentSession }),
      ).toEqual({
        ok: true,
        place: { projectRoot: '/Users/me/brain' },
      });
      expect(
        await startOf(
          { editorRoot: BRAIN_FOLDER, launchCli, agentSession: host.agentSession },
          '/Users/me/brain/docs',
        ),
      ).toEqual({
        ok: true,
        place: { projectRoot: '/Users/me/brain', cwd: '/Users/me/brain/docs' },
      });
    }
    expect(host.prepared).toEqual([]);
  });

  test('each agent CLI launch in an editor window whose terminal root is the home directory starts in a new session folder of the brain with its pin, whatever folder was saved', async () => {
    const host = agentHostStandIn();
    const starts = [];
    for (const savedCwd of [undefined, '/Users/me/brain/docs', undefined])
      starts.push(
        await startOf(
          { editorRoot: HOME, launchCli: 'codex', agentSession: host.agentSession },
          savedCwd,
        ),
      );

    expect(host.prepared.map(({ brain, cli }) => [brain, cli])).toEqual([
      [TEAM_NOTES, 'codex'],
      [TEAM_NOTES, 'codex'],
      [TEAM_NOTES, 'codex'],
    ]);
    const sessionIds = host.prepared.map(({ sessionId }) => sessionId);
    expect(new Set(sessionIds).size).toBe(3);
    expect(starts).toEqual(
      sessionIds.map((sessionId) => ({
        ok: true,
        place: {
          projectRoot: null,
          cwd: sessionFolderOf(TEAM_NOTES, sessionId),
          brainPin: pinOf(TEAM_NOTES),
          binDirs: [join(sessionOf(TEAM_NOTES, sessionId).folder, 'bin')],
          codexCommand: join(sessionOf(TEAM_NOTES, sessionId).folder, 'bin', 'codex'),
          agentSession: sessionOf(TEAM_NOTES, sessionId),
        },
      })),
    );
  });

  test("a Codex launch puts its session's own command folder first, ahead of the brain's command folders, and names its codex command, and a Claude Code launch gets neither", async () => {
    const written: AgentCliSession[] = [];
    const sessions: TerminalStartRequest['sessions'] = {
      ...sessionsStandIn(),
      codexCommand: async (session) => {
        written.push(session);
        return join(session.folder, 'bin', 'codex');
      },
    };
    const commandFolders = async () => ['/Users/me/.openknowledge/agents/bin'];

    const codex = await startOf({ editorRoot: HOME, launchCli: 'codex', sessions, commandFolders });
    const claude = await startOf({
      editorRoot: HOME,
      launchCli: 'claude',
      sessions,
      commandFolders,
    });

    expect(written).toHaveLength(1);
    expect(codex.ok && codex.place.binDirs).toEqual([
      join(written[0]?.folder ?? '', 'bin'),
      '/Users/me/.openknowledge/agents/bin',
    ]);
    expect(claude.ok && claude.place.binDirs).toEqual(['/Users/me/.openknowledge/agents/bin']);
    expect(codex.ok && codex.place.codexCommand).toBe(
      join(written[0]?.folder ?? '', 'bin', 'codex'),
    );
    expect(claude.ok && !('codexCommand' in claude.place)).toBe(true);
  });

  test("a plain shell in that window starts in the home directory, or in the folder it was saved in, with no brain folder, no session folder and the brain's pin", async () => {
    const host = agentHostStandIn();
    expect(
      await startOf({ editorRoot: HOME, launchCli: undefined, agentSession: host.agentSession }),
    ).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
    expect(host.prepared).toEqual([]);
    expect(await startOf({ editorRoot: HOME, launchCli: undefined })).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
    expect(await startOf({ editorRoot: HOME, launchCli: undefined }, '/Users/me/notes')).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me/notes', brainPin: pinOf(TEAM_NOTES) },
    });
  });

  test('a plain shell in that window still starts in the home directory, unpinned, when the window names no brain to pin', async () => {
    expect(await startOf({ editorRoot: HOME, launchCli: undefined, windowBrain: null })).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me' },
    });
  });

  test('an agent CLI in a window with no brain to start a session folder for is not started', async () => {
    const warnings: Record<string, unknown>[] = [];
    const start = await startOf({
      editorRoot: HOME,
      launchCli: 'claude',
      windowBrain: null,
      log: { warn: (fields) => warnings.push(fields) },
    });

    expect(start).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    expect(warnings).toEqual([expect.objectContaining({ reason: 'no-brain', cli: 'claude' })]);
  });

  test('an agent CLI whose session folder cannot be prepared is not started, in the home directory or anywhere else', async () => {
    const warnings: Record<string, unknown>[] = [];
    for (const context of [
      { editorRoot: HOME },
      { terminalWindow: homeWindow },
    ] satisfies Partial<TerminalStartRequest>[]) {
      const start = await startOf({
        ...context,
        launchCli: 'claude',
        agentSession: async () => {
          throw new Error('agent host exited');
        },
        log: { warn: (fields) => warnings.push(fields) },
      });
      expect(start).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    }
    expect(warnings).toEqual([
      expect.objectContaining({ reason: 'failed', cli: 'claude' }),
      expect.objectContaining({ reason: 'failed', cli: 'claude' }),
    ]);
  });

  test('an agent CLI that will not run because preflight could not find it falls back to a plain pinned shell in the home directory when its session folder cannot be prepared', async () => {
    for (const context of [
      { editorRoot: HOME },
      { terminalWindow: homeWindow },
    ] satisfies Partial<TerminalStartRequest>[]) {
      const start = await startOf({
        ...context,
        launchCli: 'claude',
        launchCommandRuns: false,
        agentSession: async () => {
          throw new Error('agent host exited');
        },
      });
      expect(start).toEqual({
        ok: true,
        place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
      });
    }
    expect(
      await startOf({
        terminalWindow: { root: HOME, projectName: 'Team Notes' },
        launchCli: 'claude',
        launchCommandRuns: false,
      }),
    ).toEqual({ ok: true, place: { projectRoot: null, cwd: '/Users/me' } });
  });

  test('a plain shell carries the pin of the brain its window showed when it was requested', async () => {
    const saved = Promise.withResolvers<string | undefined>();
    const start = startOf({
      editorRoot: HOME,
      launchCli: undefined,
      windowBrain: TEAM_NOTES,
      savedCwd: () => saved.promise,
    });
    saved.resolve(undefined);

    expect(await start).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
  });

  test('the plain shell fallback for an agent CLI carries the pin of the brain its window showed when it was requested', async () => {
    const preparing = Promise.withResolvers<void>();
    const start = startOf({
      editorRoot: HOME,
      launchCli: 'claude',
      launchCommandRuns: false,
      windowBrain: TEAM_NOTES,
      agentSession: async () => {
        await preparing.promise;
        throw new Error('agent host exited');
      },
    });
    preparing.resolve();

    expect(await start).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
  });

  test('a terminal window with a brain folder starts shells and agent CLIs in that folder', async () => {
    for (const launchCli of CLIS) {
      expect(await startOf({ terminalWindow: brainFolderWindow, launchCli })).toEqual({
        ok: true,
        place: { projectRoot: '/Users/me/brain' },
      });
    }
  });

  test("a terminal window opened in the home directory starts plain shells there and agent CLIs in a new session folder of the brain it was opened from, both with that brain's pin", async () => {
    const host = agentHostStandIn();
    const fromRecipesWindow = {
      terminalWindow: homeWindow,
      windowBrain: RECIPES,
      agentSession: host.agentSession,
    };

    expect(await startOf({ ...fromRecipesWindow, launchCli: undefined })).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
    const agent = await startOf(
      { ...fromRecipesWindow, launchCli: 'claude' },
      '/Users/me/elsewhere',
    );
    const session = onlySession(host.prepared);
    expect([session.brain, session.cli]).toEqual([TEAM_NOTES, 'claude']);
    expect(agent).toEqual({
      ok: true,
      place: {
        projectRoot: null,
        cwd: sessionFolderOf(TEAM_NOTES, session.sessionId),
        brainPin: pinOf(TEAM_NOTES),
        agentSession: sessionOf(TEAM_NOTES, session.sessionId),
      },
    });
  });

  test("a terminal window opened in the home directory follows its brain's folder sync turned on since: shells and agent CLIs start in the synced folder, unpinned, with no session folder", async () => {
    const synced = new Map([[TEAM_NOTES, BRAIN_FOLDER]]);
    const host = agentHostStandIn();
    const syncedSinceOpening = {
      terminalWindow: homeWindow,
      windowBrain: RECIPES,
      brainRoot: (brain: AgentWindowBrain) => synced.get(brain) ?? HOME,
      agentSession: host.agentSession,
    };

    for (const launchCli of CLIS) {
      expect(await startOf({ ...syncedSinceOpening, launchCli })).toEqual({
        ok: true,
        place: { projectRoot: '/Users/me/brain' },
      });
    }
    expect(host.prepared).toEqual([]);
  });

  test("a terminal window opened in its brain's synced folder starts plain shells in the home directory and agent CLIs in a new session folder, both pinned, once folder sync is turned off", async () => {
    const openedSynced: TerminalWindowContext = {
      root: BRAIN_FOLDER,
      projectName: 'Team Notes',
      brain: TEAM_NOTES,
    };
    const host = agentHostStandIn();
    const unsyncedSinceOpening = {
      terminalWindow: openedSynced,
      windowBrain: RECIPES,
      brainRoot: () => HOME,
      agentSession: host.agentSession,
    };

    expect(await startOf({ ...unsyncedSinceOpening, launchCli: undefined })).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
    const agent = await startOf({ ...unsyncedSinceOpening, launchCli: 'claude' });
    const session = onlySession(host.prepared);
    expect(session.brain).toBe(TEAM_NOTES);
    expect(agent).toEqual({
      ok: true,
      place: {
        projectRoot: null,
        cwd: sessionFolderOf(TEAM_NOTES, session.sessionId),
        brainPin: pinOf(TEAM_NOTES),
        agentSession: sessionOf(TEAM_NOTES, session.sessionId),
      },
    });
  });

  test('a terminal window opened in the home directory without a brain starts plain shells there, unpinned, and no agent CLI', async () => {
    const brainless: TerminalWindowContext = { root: HOME, projectName: 'Team Notes' };

    expect(await startOf({ terminalWindow: brainless, launchCli: undefined })).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me' },
    });
    expect(await startOf({ terminalWindow: brainless, launchCli: 'claude' })).toEqual({
      ok: false,
      reason: 'agent-folder-unavailable',
    });
  });

  test.each([
    { root: 'the home directory', editorRoot: HOME, launchCli: undefined },
    { root: 'its synced folder', editorRoot: BRAIN_FOLDER, launchCli: undefined },
    { root: 'its synced folder', editorRoot: BRAIN_FOLDER, launchCli: 'claude' as const },
  ])(
    "a terminal of a Cloud brain starting in $root checks its saved folder only after the brain's leftover session folders are cleared",
    async ({ editorRoot, launchCli }) => {
      const sweep = Promise.withResolvers<void>();
      const cleared: AgentWindowBrain[] = [];
      let savedChecked = false;
      const start = startOf({
        editorRoot,
        launchCli,
        sessions: sessionsStandIn(async (brain) => {
          cleared.push(brain);
          await sweep.promise;
        }),
        savedCwd: async () => {
          savedChecked = true;
          return undefined;
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(cleared).toEqual([TEAM_NOTES]);
      expect(savedChecked).toBe(false);

      sweep.resolve();
      expect((await start).ok).toBe(true);
      expect(savedChecked).toBe(true);
    },
  );

  test('a terminal of a brain folder that shows no Cloud brain clears no session folders', async () => {
    const cleared: AgentWindowBrain[] = [];
    for (const launchCli of CLIS)
      await startOf({
        editorRoot: BRAIN_FOLDER,
        launchCli,
        windowBrain: null,
        sessions: sessionsStandIn(async (brain) => {
          cleared.push(brain);
        }),
      });

    expect(cleared).toEqual([]);
  });

  test('an agent CLI whose session folder fails partway through preparing is not started and leaves no folder behind', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'ok-terminal-start-'));
    onTestFinished(() => removeTempDirBestEffort(stateDir));
    const sessions = createAgentCliSessions({
      platform: 'darwin',
      stateDirOf: () => stateDir,
      resourceOf: () => undefined,
      mcpOf: () => ({ command: '/ok/cli/bin/ok.sh', args: ['mcp'] }),
      signIn: { prefix: 'ok-terminal-sign-in-test-' },
      log: { warn: () => {} },
    });

    const start = await startOf({
      editorRoot: HOME,
      launchCli: 'claude',
      sessions,
      agentSession: async (_brain, _cli, sessionId) => {
        await mkdir(join(stateDir, 'terminal-sessions', sessionId, 'scratch'), {
          recursive: true,
        });
        throw new Error('the agent host exited while preparing the folder');
      },
    });
    await sessions.settled();

    expect(start).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    expect(await readdir(join(stateDir, 'terminal-sessions'))).toEqual([]);
  });

  test("a Codex launch whose session's codex command cannot be written is not started and leaves no folder behind, or falls back to a plain pinned shell when its launch would not run", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'ok-terminal-start-'));
    onTestFinished(() => removeTempDirBestEffort(stateDir));
    const sessions = createAgentCliSessions({
      platform: 'darwin',
      stateDirOf: () => stateDir,
      resourceOf: () => undefined,
      mcpOf: () => ({ command: '/ok/cli/bin/ok.sh', args: ['mcp'] }),
      signIn: { prefix: 'ok-terminal-sign-in-test-' },
      log: { warn: () => {} },
    });
    const warnings: Record<string, unknown>[] = [];
    const preparedWithoutRoomForCommands: TerminalStartRequest['agentSession'] = async (
      _brain,
      _cli,
      sessionId,
    ) => {
      const session = join(stateDir, 'terminal-sessions', sessionId);
      await mkdir(join(session, 'scratch'), { recursive: true });
      await writeFile(join(session, 'bin'), 'not a folder');
      return join(session, 'scratch');
    };

    const refused = await startOf({
      editorRoot: HOME,
      launchCli: 'codex',
      sessions,
      agentSession: preparedWithoutRoomForCommands,
      log: { warn: (fields) => warnings.push(fields) },
    });
    const fallback = await startOf({
      editorRoot: HOME,
      launchCli: 'codex',
      launchCommandRuns: false,
      sessions,
      agentSession: preparedWithoutRoomForCommands,
    });
    await sessions.settled();

    expect(refused).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    expect(warnings).toEqual([expect.objectContaining({ reason: 'failed', cli: 'codex' })]);
    expect(fallback).toEqual({
      ok: true,
      place: { projectRoot: null, cwd: '/Users/me', brainPin: pinOf(TEAM_NOTES) },
    });
    expect(await readdir(join(stateDir, 'terminal-sessions'))).toEqual([]);
  });

  test('a window with no terminal root and no terminal window context is refused', async () => {
    for (const launchCli of CLIS) {
      expect(await startOf({ launchCli })).toEqual({ ok: false, reason: 'no-project' });
    }
  });
});
