import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { EDITOR_TARGETS, writeEditorMcpConfig } from '@inkeep/openknowledge';
import {
  buildPosixCliLaunch,
  composeScratchLaunchPrompt,
  composeTerminalBareLaunchPrompt,
  currentMcpServerName,
  type TerminalCli,
  type TerminalLaunchCommand,
  type TerminalScratchNote,
} from '@inkeep/openknowledge-core';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  type CloudTokenResult,
  readCloudSignInFile,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import {
  type CodexMcpServer,
  codexTerminalSessionArgs,
  isMintedThreadId,
} from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createAgentCliSessions } from '../../src/main/agent-cli-sessions.ts';
import {
  type AgentWindowBrain,
  agentBrainFor,
  terminalCommandFolders,
} from '../../src/main/agents/agent-brain.ts';
import { createAgentHost } from '../../src/main/agents/agent-host.ts';
import { homeAgentWindowBrain } from '../../src/main/agents/home-agent-brain.ts';
import { terminalAgentWindowBrain } from '../../src/main/agents/window-agent-brain.ts';
import { createShownBrainFolders, type TerminalRoot } from '../../src/main/brain-folder.ts';
import type { SignedInAccount } from '../../src/main/endpoint-client/account-read.ts';
import { resolveTerminalSpawnCwd } from '../../src/main/terminal-spawn-cwd.ts';
import {
  agentSessionScratchNote,
  resolveTerminalStart,
  type TerminalPlaceRequest,
} from '../../src/main/terminal-start.ts';
import {
  brainWindowTerminalContext,
  resolveTerminalWindowBrain,
  terminalRootOfBrain,
} from '../../src/main/terminal-window.ts';
import {
  getTerminalWindowContext,
  registerTerminalWindow,
  unregisterTerminalWindow,
} from '../../src/main/terminal-window-registry.ts';
import type { ShellWindowId } from '../../src/main/window-states/window-states.ts';
import { type AgentBrain, agentCliSignInResource } from '../../src/shared/agent-host.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';
import { createAgentBrains } from '../../src/utility/agent-host/brains.ts';
import { inProcessAgentHost } from '../../src/utility/agent-host/in-process-agent-host.test-helper.ts';
import {
  terminalSignInPrefix,
  threadSignInPrefix,
} from '../../src/utility/agent-host/thread-sign-in.ts';
import { buildShellEnv } from '../../src/utility/pty-host.ts';
import { spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';
import {
  desktopTerminals,
  PLATFORMS,
  type Platform,
} from '../support/desktop-terminals.test-helper.ts';
import {
  INTERACTIVE_SHELL_SPAWN_OPTIONS,
  spawnInteractiveShellSync,
} from '../support/detached-interactive-spawn.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const WORKSPACE_ID = 'wsp_01jd8x9k2m3n4p5q6r7s8t9v0w';
const BRAIN_ID = 'brn_01jd8x9k2m3n4p5q6r7s8t9v1a';
const OTHER_BRAIN_ID = 'brn_01jd8x9k2m3n4p5q6r7s8t9v2b';
const BUNDLED_SKILL_MD =
  '---\nname: openknowledge\ndescription: Use OpenKnowledge\nmetadata:\n  openknowledge-channel: cloud\n---\nBundled.';
const CLAUDE = { executable: 'claude', args: [] };
const CODEX = { executable: 'codex', args: [] };
const SIGN_IN_RESOURCE = 'https://app.example.com/v1/mcp';
const OK_CLI = '/Applications/OpenKnowledge Cloud.app/Contents/Resources/cli/bin/ok.sh';
const PINNED_MCP_SERVER: CodexMcpServer = {
  name: currentMcpServerName(),
  command: OK_CLI,
  args: ['mcp', '--brain-id', BRAIN_ID],
  env: { OPENKNOWLEDGE_HOSTED_AGENT: '1' },
};
const DAY_MS = 86_400_000;
const terminalToken = async (): Promise<CloudTokenResult> => ({
  kind: 'token',
  token: 'terminal-token',
  expiresAt: Date.now() + DAY_MS,
});

const TERMINAL_WINDOW_ID = 81_001;

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  unregisterTerminalWindow(TERMINAL_WINDOW_ID);
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function tempDir(prefix: string, minimumPrefixLength = 0): string {
  const pathPrefix = join(tmpdir(), prefix).padEnd(minimumPrefixLength, 'x');
  const dir = mkdtempSync(pathPrefix);
  tempDirs.push(dir);
  return dir;
}

interface RigOptions {
  stateParentIsFile?: boolean;
  cliCommand?: string;
  cliCommandName?: string;
  name?: string;
  minimumHomePrefixLength?: number;
}

function cloudBrainWithoutFolderSync(options: RigOptions = {}) {
  return agentCliRig(
    {
      identity: { kind: 'cloud', workspaceId: WORKSPACE_ID, projectId: BRAIN_ID },
      name: options.name ?? 'Wine',
      folder: null,
      cloudOrigin: undefined,
    },
    options,
  );
}

async function agentCliRig(shown: AgentWindowBrain, options: RigOptions = {}) {
  const productHome = tempDir('ok-agent-cli-terminal-', options.minimumHomePrefixLength);
  const bundles = join(productHome, 'bundles');
  await mkdir(join(bundles, 'discovery'), { recursive: true });
  await writeFile(join(bundles, 'discovery', 'SKILL.md'), BUNDLED_SKILL_MD);
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', bundles);
  const personHome = join(productHome, 'person-home');
  await mkdir(personHome);
  vi.stubEnv('HOME', personHome);
  vi.stubEnv('USERPROFILE', personHome);
  vi.stubEnv('CODEX_HOME', join(personHome, '.codex'));
  const agentProjectOf = (brain: AgentWindowBrain): AgentBrain =>
    agentBrainFor({
      home: productHome,
      cliPath: OK_CLI,
      cliCommand: options.cliCommand ?? process.execPath,
      cliCommandName: options.cliCommandName ?? DESKTOP_VARIANTS.cloud.cliCommandName,
      name: brain.name,
      project: brain.identity,
      syncedFolder: brain.folder,
    });
  const projectOf = (brain: AgentWindowBrain): AgentBrain => ({
    ...agentProjectOf(brain),
    mcp: { command: join(productHome, 'missing-ok-cli'), args: [] },
  });
  const project = projectOf(shown);
  if (options.stateParentIsFile === true) {
    await mkdir(join(project.stateDir, '..'), { recursive: true });
    await writeFile(project.stateDir, 'not a folder');
  }
  const globalDir = tempDir('ok-agent-cli-global-');
  const projects = createAgentBrains(globalDir);
  const host = createAgentHost({
    fork: () => inProcessAgentHost(projects),
    log: { info: () => {}, warn: () => {} },
  });
  onTestFinished(async () => {
    host.stop();
    await projects.close();
  });
  return {
    home: productHome,
    personHome,
    globalDir,
    shown,
    project,
    projectOf,
    agentProjectOf,
    host,
  };
}

type CloudBrain = Awaited<ReturnType<typeof agentCliRig>>;

const CLOUD_SERVER = parseCloudServer('https://app.example.com');
const ACCOUNT_ID = 'acct_01jd8x9k2m3n4p5q6r7s8t9v3c';
const SIGNED_IN: SignedInAccount = {
  status: 'signed-in',
  cloudOrigin: CLOUD_SERVER,
  accountId: ACCOUNT_ID,
};
const HOMES = [
  {
    where: "This Mac's Home",
    view: { kind: 'home', place: { host: 'device' } },
    stateFolders: ['this_device', 'home'],
  },
  {
    where: "a workspace's Home",
    stateFolders: [WORKSPACE_ID, 'home'],
    view: {
      kind: 'home',
      place: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: ACCOUNT_ID },
        workspaceId: WORKSPACE_ID,
      },
      name: 'Acme',
    },
  },
] as const satisfies readonly {
  where: string;
  view: WindowView;
  stateFolders: readonly [string, 'home'];
}[];

async function homeWithNoBrainChosen(view: WindowView, options: RigOptions = {}) {
  const homeChats = homeAgentWindowBrain(view, SIGNED_IN);
  if (homeChats === null) throw new Error('the view is not a Home its chats can run on');
  const rig = await agentCliRig(homeChats, options);
  const terminals: EditorWindowStandIn = {
    shows: terminalAgentWindowBrain(null, view, SIGNED_IN),
    root: { kind: 'home', folder: rig.personHome },
  };
  return { ...rig, window: { editor: terminals } };
}

const HOME_ROOT: TerminalRoot = { kind: 'home', folder: '/Users/someone' };

interface EditorWindowStandIn {
  shows: AgentWindowBrain | null;
  root?: TerminalRoot;
}

function launcher(
  brain: CloudBrain,
  inherited: Record<string, string> = {},
  where: { readonly terminalWindow: number } | { readonly editor: EditorWindowStandIn } = {
    editor: { shows: brain.shown },
  },
  rig: {
    readonly platform?: Platform;
    readonly machine?: { readonly env: Record<string, string>; readonly cwd: string };
    readonly signInRoot?: string;
    readonly requestToken?: () => Promise<CloudTokenResult>;
    readonly launchWaitMs?: number;
    readonly brainRoot?: (brain: AgentWindowBrain) => TerminalRoot | null;
  } = {},
) {
  const platform = rig.platform ?? 'darwin';
  const sessionWarnings: Record<string, unknown>[] = [];
  const signInRoot = rig.signInRoot ?? tempDir('ok-terminal-sign-in-root-');
  const signInPrefix = terminalSignInPrefix(brain.globalDir);
  const sessions = createAgentCliSessions({
    platform,
    stateDirOf: (shown) => brain.projectOf(shown).stateDir,
    resourceOf: () => agentCliSignInResource(platform, { cloudMcpResource: SIGN_IN_RESOURCE }),
    mcpOf: (shown) => brain.agentProjectOf(shown).mcp,
    signIn: {
      prefix: signInPrefix,
      root: signInRoot,
      requestToken: rig.requestToken ?? terminalToken,
      ...(rig.launchWaitMs === undefined ? {} : { launchWaitMs: rig.launchWaitMs }),
    },
    log: { warn: (fields) => sessionWarnings.push(fields) },
  });
  const terminals = desktopTerminals(
    platform,
    inherited,
    rig.machine ?? PLATFORMS[platform],
    (end) => sessions.ended(end),
  );
  const warnings: Record<string, unknown>[] = [];
  const cwdRejections: Record<string, unknown>[] = [];
  const place = (): TerminalPlaceRequest => ({
    ...('editor' in where
      ? {
          editorRoot: where.editor.root ?? HOME_ROOT,
          terminalWindow: undefined,
          windowBrain: where.editor.shows,
        }
      : {
          editorRoot: null,
          terminalWindow: getTerminalWindowContext(where.terminalWindow),
          windowBrain: null,
        }),
    brainRoot: rig.brainRoot ?? (() => HOME_ROOT),
  });
  const scratchNote = () => agentSessionScratchNote(place(), brain.projectOf);
  const resolve = (cli: TerminalCli | undefined, savedCwd?: string) =>
    resolveTerminalStart({
      ...place(),
      launchCli: cli,
      launchCommandRuns: cli !== undefined,
      savedCwd: () =>
        resolveTerminalSpawnCwd(savedCwd, {
          home: brain.home,
          warn: (rejection) => cwdRejections.push(rejection),
        }),
      sessions,
      agentSession: (shown, launched, sessionId) =>
        brain.host.terminalSession(brain.projectOf(shown), launched, sessionId),
      brainPin: (shown) => brain.projectOf(shown).cli.pin,
      commandFolders: (shown) =>
        terminalCommandFolders(platform, brain.home, brain.projectOf(shown).cli),
      log: { warn: (fields) => warnings.push(fields) },
    });
  const open = async (
    cli: TerminalCli | undefined,
    savedCwd?: string,
    launchCommand: TerminalLaunchCommand = CLAUDE,
  ) => {
    const start = await resolve(cli, savedCwd);
    if (!start.ok) return start;
    const launched = cli === undefined ? {} : { launchCommand };
    return {
      ok: true,
      terminal: terminals.start({ cwd: undefined, ...start.place, ...launched }),
    } as const;
  };
  const launch = async (
    cli: TerminalCli | undefined,
    savedCwd?: string,
    launchCommand?: TerminalLaunchCommand,
  ) => {
    const opened = await open(cli, savedCwd, launchCommand);
    if (!opened.ok) throw new Error(`the launch was refused: ${opened.reason}`);
    const { ptyId, options, file, args } = opened.terminal;
    return { ptyId, cwd: options.cwd, env: options.env, file, args };
  };
  const ended = async (ptyId: string) => {
    await terminals.endOf(ptyId);
    await sessions.settled();
  };
  return {
    open,
    launch,
    resolve,
    scratchNote,
    ended,
    terminals,
    sessions,
    warnings,
    sessionWarnings,
    cwdRejections,
    signInRoot,
    signInPrefix,
  };
}

function expectSessionFolder(brain: CloudBrain, cwd: string): string {
  expect(basename(cwd)).toBe('scratch');
  expect(dirname(dirname(cwd))).toBe(join(brain.project.stateDir, 'terminal-sessions'));
  expect(basename(dirname(cwd))).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  return cwd;
}

describe('an agent CLI launched in a Cloud brain without folder sync', () => {
  test("starts each launch in a fresh folder of its own under the brain's terminal sessions folder, with OpenKnowledge skills and the brain pin, and nothing from an earlier launch carries over", async () => {
    const windows = process.platform === 'win32';
    const brain = await cloudBrainWithoutFolderSync({ minimumHomePrefixLength: windows ? 60 : 0 });
    const { launch, warnings } = launcher(brain);

    const first = await launch('claude');
    const firstFolder = expectSessionFolder(brain, first.cwd);
    if (windows) {
      expect(join(dirname(firstFolder), 'skill-mirror-stage-XXXXXX').length).toBeGreaterThan(248);
    }
    expect(first.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(await readdir(join(firstFolder, '.claude/skills'))).toContain('openknowledge');
    await writeFile(join(firstFolder, 'notes.md'), 'left by the first session');

    const elsewhere = tempDir('ok-saved-terminal-folder-');
    const second = await launch('claude', elsewhere);
    const secondFolder = expectSessionFolder(brain, second.cwd);

    expect(secondFolder).not.toBe(firstFolder);
    expect(second.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(existsSync(join(secondFolder, 'notes.md'))).toBe(false);
    expect(await readdir(join(secondFolder, '.claude/skills'))).toContain('openknowledge');
    expect(existsSync(join(firstFolder, 'notes.md'))).toBe(true);
    expect(existsSync(join(brain.project.stateDir, 'terminal'))).toBe(false);
    expect((await readdir(brain.project.stateDir)).filter(isMintedThreadId)).toEqual([]);
    expect(warnings).toEqual([]);
  }, 30_000);

  test("a plain New Terminal in the same brain still starts in the home directory with the brain's pin and prepares no session folder", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch } = launcher(brain, { OK_BRAIN: 'projects/elsewhere' });

    const plain = await launch(undefined);

    expect(plain.cwd).toBe(HOME_ROOT.folder);
    expect([plain.env.OK_BRAIN, plain.env.OK_BRAIN_ID]).toEqual([undefined, BRAIN_ID]);
    expect(existsSync(join(brain.project.stateDir, 'terminal-sessions'))).toBe(false);
    expect(existsSync(join(brain.project.stateDir, 'terminal'))).toBe(false);
  }, 30_000);

  test('starts nothing, in the home directory or anywhere else, when its session folder cannot be created', async () => {
    const brain = await cloudBrainWithoutFolderSync({ stateParentIsFile: true });
    const { open, warnings } = launcher(brain);

    const refused = await open('claude');

    expect(refused).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    expect(warnings).toEqual([
      expect.objectContaining({ event: 'agent-terminal-folder-unavailable', reason: 'failed' }),
    ]);
  }, 30_000);
});

describe('a terminal window opened from a Cloud brain without folder sync', () => {
  test('starts agent CLIs in a session folder of that brain with its skills and pin, and plain shells in the home directory with the pin, after the window it was opened from moves to another brain', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const source: EditorWindowStandIn = { shows: brain.shown };
    const opened = resolveTerminalWindowBrain(source, {
      isTerminalAvailable: () => true,
      getEditorContext: (win) =>
        win.shows === null
          ? undefined
          : { projectName: win.shows.name, terminalRoot: HOME_ROOT, brain: win.shows },
      getTerminalContext: () => undefined,
    });
    if (opened === undefined) throw new Error('New Terminal Window found no project');
    registerTerminalWindow(TERMINAL_WINDOW_ID, opened);
    source.shows = {
      ...brain.shown,
      identity: { ...brain.shown.identity, projectId: OTHER_BRAIN_ID },
    };
    const { launch, warnings } = launcher(brain, {}, { terminalWindow: TERMINAL_WINDOW_ID });

    const agent = await launch('claude');
    const plain = await launch(undefined);

    const sessionFolder = expectSessionFolder(brain, agent.cwd);
    expect(agent.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(await readdir(join(sessionFolder, '.claude/skills'))).toContain('openknowledge');
    expect(plain.cwd).toBe(HOME_ROOT.folder);
    expect(plain.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(warnings).toEqual([]);
  }, 30_000);
});

describe('what an agent CLI launched in a Cloud brain without folder sync is told about its folder', () => {
  test("its window is handed the brain's scratch note, the one that brain's chats get, naming the brain, the scratch folder and the pinned command", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { scratchNote, launch } = launcher(brain);

    const handed = await scratchNote();
    const started = await launch('codex', undefined, CODEX);

    expectSessionFolder(brain, started.cwd);
    expect(handed).toEqual({ note: brain.agentProjectOf(brain.shown).scratchNote });
    expect(handed?.note).toBe(
      'The user\'s brain is "Wine", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain. ' +
        'When the user asks about their files, documents, or brain, they mean this brain: read and change it with the ' +
        '`openknowledge-cloud` command, which is already pinned to it, so leave out `--brain`; "Wine" is a display name, ' +
        'not a value for `--brain`.',
    );
  }, 30_000);

  test('a terminal window opened from that brain is handed the same note', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const source: EditorWindowStandIn = { shows: brain.shown };
    const opened = resolveTerminalWindowBrain(source, {
      isTerminalAvailable: () => true,
      getEditorContext: (win) =>
        win.shows === null
          ? undefined
          : { projectName: win.shows.name, terminalRoot: HOME_ROOT, brain: win.shows },
      getTerminalContext: () => undefined,
    });
    if (opened === undefined) throw new Error('New Terminal Window found no project');
    registerTerminalWindow(TERMINAL_WINDOW_ID, opened);
    const { scratchNote, launch } = launcher(brain, {}, { terminalWindow: TERMINAL_WINDOW_ID });

    const handed = await scratchNote();
    expectSessionFolder(brain, (await launch('claude')).cwd);

    expect(handed?.note).toBe(brain.agentProjectOf(brain.shown).scratchNote);
  }, 30_000);

  test.each([
    ['a Cloud brain with folder sync', (brain: CloudBrain) => brain.shown],
    ['a local brain', () => null],
  ])(
    'a window of %s is handed no note, and its agent CLIs start in its folder',
    async (_kind, shows) => {
      const brain = await cloudBrainWithoutFolderSync();
      const synced = tempDir('ok-brain-folder-');
      const { scratchNote, launch } = launcher(
        brain,
        {},
        {
          editor: { shows: shows(brain), root: { kind: 'brain-folder', folder: synced } },
        },
      );

      expect(await scratchNote()).toBeUndefined();
      expect((await launch('claude')).cwd).toBe(synced);
    },
    30_000,
  );
});

describe("an agent CLI terminal's session folder in a Cloud brain without folder sync", () => {
  test('stays with its files while its terminal runs, through other terminals ending and starting, and is removed once its own shell has exited', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, ended, terminals, sessionWarnings } = launcher(brain);
    const first = await launch('claude');
    const second = await launch('claude');
    const firstSession = dirname(expectSessionFolder(brain, first.cwd));
    const secondSession = dirname(expectSessionFolder(brain, second.cwd));
    await writeFile(join(first.cwd, 'notes.md'), 'kept while its terminal runs');

    terminals.exitShell(second.ptyId);
    await ended(second.ptyId);
    await launch(undefined);
    await launch('claude');

    expect(existsSync(secondSession)).toBe(false);
    expect(await readFile(join(first.cwd, 'notes.md'), 'utf8')).toBe(
      'kept while its terminal runs',
    );

    terminals.exitShell(first.ptyId);
    await ended(first.ptyId);

    expect(existsSync(firstSession)).toBe(false);
    expect(sessionWarnings).toEqual([]);
  }, 30_000);

  type Terminals = ReturnType<typeof launcher>['terminals'];
  test.each([
    {
      ending: 'its tab is closed',
      end: (terminals: Terminals, ptyId: string) => terminals.kill(ptyId),
    },
    {
      ending: 'the person exits its shell',
      end: (terminals: Terminals, ptyId: string) => terminals.exitShell(ptyId, 0),
    },
    { ending: 'its window closes', end: (terminals: Terminals) => terminals.closeWindow() },
  ])(
    'is removed when $ending, and the other terminals keep theirs',
    async ({ end }) => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, ended, terminals } = launcher(brain);
      const ending = await launch('claude');

      end(terminals, ending.ptyId);
      await ended(ending.ptyId);

      expect(existsSync(dirname(ending.cwd))).toBe(false);
      expect(existsSync(join(brain.project.stateDir, 'terminal-sessions'))).toBe(true);
    },
    30_000,
  );

  test.each(['quit', 'update-install', 'relaunch'] as const)(
    'is gone once the terminals have shut down for app %s, though the agent host stopped first',
    async (cause) => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, terminals, sessions } = launcher(brain);
      const running = await launch('claude');
      await writeFile(join(running.cwd, 'notes.md'), 'made by the CLI');

      brain.host.stop();
      await terminals.quit(cause);
      await sessions.settled();

      expect(existsSync(dirname(running.cwd))).toBe(false);
    },
    30_000,
  );

  test('is removed when its terminal is cancelled before its shell spawns', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { resolve, terminals, sessions } = launcher(brain);
    const start = await resolve('claude');
    if (!start.ok) throw new Error(`the launch was refused: ${start.reason}`);
    const cwd = expectSessionFolder(brain, start.place.cwd ?? '');
    const ptyId = terminals.reserve(start.place);
    expect(existsSync(cwd)).toBe(true);

    terminals.kill(ptyId);
    await sessions.settled();

    expect(existsSync(dirname(cwd))).toBe(false);
  }, 30_000);

  test('is removed when the launch is refused after its folder was prepared, before any terminal was made for it', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { resolve, sessions } = launcher(brain);
    const start = await resolve('claude');
    if (!start.ok || start.place.agentSession === undefined)
      throw new Error('the launch prepared no session folder');
    expect(existsSync(start.place.agentSession.folder)).toBe(true);

    sessions.release(start.place.agentSession);
    await sessions.settled();

    expect(existsSync(start.place.agentSession.folder)).toBe(false);
  }, 30_000);
});

describe.skipIf(process.platform === 'win32')(
  "an agent CLI terminal's sign-in file in a Cloud brain without folder sync",
  () => {
    test("is named for the whole shell, readable by the person alone and accepted by the command for the brain's Cloud resource, and lives outside the session folder", async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, signInRoot, signInPrefix, sessionWarnings } = launcher(brain);

      const codex = await launch('codex', undefined, CODEX);

      const file = codex.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      expect(dirname(dirname(file))).toBe(signInRoot);
      expect(basename(dirname(file)).startsWith(signInPrefix)).toBe(true);
      expect(readCloudSignInFile(file, SIGN_IN_RESOURCE)).toMatchObject({
        token: 'terminal-token',
      });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const session = dirname(expectSessionFolder(brain, codex.cwd));
      const sessionFiles = (await readdir(session, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
      expect(sessionFiles.length).toBeGreaterThan(0);
      for (const path of sessionFiles) expect(await readFile(path, 'utf8')).not.toContain(file);
      expect(sessionWarnings).toEqual([]);
    }, 30_000);

    test('stays while its terminal runs, through another terminal of the brain ending, and is removed once its own shell has exited', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, ended, terminals } = launcher(brain);
      const first = await launch('codex', undefined, CODEX);
      const second = await launch('claude');
      const firstFile = first.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      const secondFile = second.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      expect(dirname(secondFile)).not.toBe(dirname(firstFile));

      terminals.exitShell(second.ptyId);
      await ended(second.ptyId);

      expect(existsSync(dirname(secondFile))).toBe(false);
      expect(readCloudSignInFile(firstFile, SIGN_IN_RESOURCE)).toMatchObject({
        token: 'terminal-token',
      });

      terminals.exitShell(first.ptyId);
      await ended(first.ptyId);

      expect(existsSync(dirname(firstFile))).toBe(false);
    }, 30_000);

    type Ending = (terminals: ReturnType<typeof launcher>['terminals'], ptyId: string) => unknown;
    test.each<{ ending: string; end: Ending }>([
      { ending: 'its tab is closed', end: (terminals, ptyId) => terminals.kill(ptyId) },
      { ending: 'its window closes', end: (terminals) => terminals.closeWindow() },
      { ending: 'the app quits', end: (terminals) => terminals.quit('quit') },
      { ending: 'the app updates', end: (terminals) => terminals.quit('update-install') },
      { ending: 'the app relaunches', end: (terminals) => terminals.quit('relaunch') },
    ])(
      'is removed when $ending, though the agent host stopped first',
      async ({ end }) => {
        const brain = await cloudBrainWithoutFolderSync();
        const { launch, ended, terminals, sessions } = launcher(brain);
        const ending = await launch('codex', undefined, CODEX);
        const file = ending.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
        expect(existsSync(file)).toBe(true);

        brain.host.stop();
        await end(terminals, ending.ptyId);
        await ended(ending.ptyId);
        await sessions.settled();

        expect(existsSync(dirname(file))).toBe(false);
      },
      30_000,
    );

    test('is removed when its terminal is cancelled before its shell spawns, or the launch is refused before a terminal was made for it', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { resolve, terminals, sessions, signInRoot } = launcher(brain);
      const cancelled = await resolve('codex');
      const refused = await resolve('codex');
      if (!cancelled.ok || !refused.ok || refused.place.agentSession === undefined)
        throw new Error('the launches were refused');
      const files = [cancelled.place.signInFile ?? '', refused.place.signInFile ?? ''];
      expect(files.filter((file) => existsSync(file))).toEqual(files);

      terminals.kill(terminals.reserve(cancelled.place));
      sessions.release(refused.place.agentSession);
      await sessions.settled();

      expect(await readdir(signInRoot)).toEqual([]);
    }, 30_000);

    test('is written for every agent CLI the launcher starts, as agent chats get one whatever their agent', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch } = launcher(brain);

      const claude = await launch('claude');

      expect(
        readCloudSignInFile(claude.env[CLOUD_SIGN_IN_FILE_ENV] ?? '', SIGN_IN_RESOURCE),
      ).toMatchObject({ token: 'terminal-token' });
    }, 30_000);

    test('does not hold up the launch past the launch wait when the token is slow, and appears once the token arrives', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const token = Promise.withResolvers<CloudTokenResult>();
      const { launch } = launcher(brain, {}, undefined, {
        requestToken: () => token.promise,
        launchWaitMs: 10,
      });

      const codex = await launch('codex', undefined, CODEX);
      const file = codex.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      expect(existsSync(file)).toBe(false);
      expectSessionFolder(brain, codex.cwd);

      token.resolve({ kind: 'token', token: 'late-token', expiresAt: Date.now() + DAY_MS });
      await vi.waitFor(
        () => expect(readCloudSignInFile(file, SIGN_IN_RESOURCE)?.token).toBe('late-token'),
        { timeout: 5_000 },
      );
    }, 30_000);

    test('leaves the terminal to start in its session folder without the variable, and says why, when it cannot be written', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const notAFolder = join(tempDir('ok-sign-in-parent-'), 'not-a-folder');
      await writeFile(notAFolder, 'a file where the temp folder belongs');
      const { launch, warnings } = launcher(brain, {}, undefined, { signInRoot: notAFolder });

      const codex = await launch('codex', undefined, CODEX);

      expectSessionFolder(brain, codex.cwd);
      expect(codex.env.OK_BRAIN_ID).toBe(BRAIN_ID);
      expect(codex.env[CLOUD_SIGN_IN_FILE_ENV]).toBeUndefined();
      expect(warnings).toEqual([
        expect.objectContaining({ event: 'terminal-sign-in-file-unavailable' }),
      ]);
    }, 30_000);

    test('is not left behind by a launch whose session folder cannot be prepared', async () => {
      const brain = await cloudBrainWithoutFolderSync({ stateParentIsFile: true });
      const { open, sessions, signInRoot } = launcher(brain);

      const refused = await open('codex', undefined, CODEX);
      await sessions.settled();

      expect(refused).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
      expect(await readdir(signInRoot)).toEqual([]);
    }, 30_000);
  },
);

describe.skipIf(process.platform === 'win32')(
  "terminal sign-in files left by an earlier app run, and the agent chats' own",
  () => {
    test("are removed before this run's first terminal sign-in file is written, leaving the chats' sign-in folders and this run's later files alone", async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const signInRoot = tempDir('ok-terminal-sign-in-root-');
      const leftover = join(signInRoot, `${terminalSignInPrefix(brain.globalDir)}earlier-run`);
      const chats = join(signInRoot, `${threadSignInPrefix(brain.globalDir)}live-chat`);
      const unrelated = join(signInRoot, 'unrelated');
      for (const folder of [leftover, chats, unrelated]) await mkdir(folder);
      const { launch, signInPrefix } = launcher(brain, {}, undefined, { signInRoot });
      expect(threadSignInPrefix(brain.globalDir).startsWith(signInPrefix)).toBe(false);
      expect(signInPrefix.startsWith(threadSignInPrefix(brain.globalDir))).toBe(false);

      const first = await launch('codex', undefined, CODEX);
      const firstFile = first.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      const second = await launch('codex', undefined, CODEX);

      expect(existsSync(leftover)).toBe(false);
      expect([existsSync(chats), existsSync(unrelated)]).toEqual([true, true]);
      expect(readCloudSignInFile(firstFile, SIGN_IN_RESOURCE)).toMatchObject({
        token: 'terminal-token',
      });
      expect(existsSync(second.env[CLOUD_SIGN_IN_FILE_ENV] ?? '')).toBe(true);
    }, 30_000);

    test("are not what an agent host starting over the same home removes: a running terminal's file stays while the host sweeps the chats' leftovers", async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, signInRoot } = launcher(brain);
      const codex = await launch('codex', undefined, CODEX);
      const file = codex.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      const chatLeftover = join(signInRoot, `${threadSignInPrefix(brain.globalDir)}earlier-chat`);
      await mkdir(chatLeftover);

      const restarted = createAgentBrains(brain.globalDir, undefined, undefined, {
        root: signInRoot,
      });
      onTestFinished(() => restarted.close());
      await vi.waitFor(() => expect(existsSync(chatLeftover)).toBe(false), { timeout: 5_000 });

      expect(readCloudSignInFile(file, SIGN_IN_RESOURCE)).toMatchObject({
        token: 'terminal-token',
      });
    }, 30_000);
  },
);

describe('terminals that get no sign-in file', () => {
  test.each([
    {
      terminal: "a Cloud brain without folder sync's plain New Terminal",
      where: (brain: CloudBrain) => ({ editor: { shows: brain.shown } }),
      cli: undefined,
    },
    {
      terminal: "a local brain's agent CLI terminal",
      where: () => ({ editor: { shows: null, root: { kind: 'brain-folder', folder: '/brain' } } }),
      cli: 'codex' as const,
    },
    {
      terminal: "a Cloud brain with folder sync's agent CLI terminal",
      where: (brain: CloudBrain) => ({
        editor: {
          shows: { ...brain.shown, folder: '/brain' },
          root: { kind: 'brain-folder', folder: '/brain' },
        },
      }),
      cli: 'codex' as const,
    },
  ] as const)(
    '$terminal has no sign-in variable, and no file is written',
    async ({ where, cli }) => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, signInRoot } = launcher(brain, {}, where(brain));

      const terminal = await launch(cli, undefined, CODEX);

      expect(terminal.env[CLOUD_SIGN_IN_FILE_ENV]).toBeUndefined();
      expect(await readdir(signInRoot)).toEqual([]);
    },
    30_000,
  );

  test('an agent CLI terminal of a Cloud brain without folder sync on Windows, as agent chats get none there', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, signInRoot } = launcher(brain, {}, undefined, { platform: 'win32' });

    const codex = await launch('codex', undefined, CODEX);

    expect(codex.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(codex.env[CLOUD_SIGN_IN_FILE_ENV]).toBeUndefined();
    expect(await readdir(signInRoot)).toEqual([]);
  }, 30_000);
});

async function plantLeftoverSession(brain: CloudBrain, name = randomUUID()): Promise<string> {
  return plantLeftoverSessionIn(brain.project.stateDir, name);
}

async function plantLeftoverSessionIn(stateDir: string, name = randomUUID()): Promise<string> {
  const folder = join(stateDir, 'terminal-sessions', name);
  await mkdir(join(folder, 'scratch'), { recursive: true });
  await writeFile(join(folder, 'scratch', 'notes.md'), 'left by an earlier app run');
  return folder;
}

describe("a Cloud brain's terminal session folders left by an earlier app run", () => {
  test.each([
    { first: 'a plain New Terminal', cli: undefined },
    { first: 'an agent CLI', cli: 'claude' as const },
  ])(
    "are removed before the brain's first terminal of this app run, $first, chooses its folder, and later starts remove nothing",
    async ({ cli }) => {
      const brain = await cloudBrainWithoutFolderSync();
      const leftovers = [await plantLeftoverSession(brain), await plantLeftoverSession(brain)];
      const notASession = await plantLeftoverSession(brain, 'kept by the person');
      const { launch, sessionWarnings } = launcher(brain);

      await launch(cli);

      expect(leftovers.filter((folder) => existsSync(folder))).toEqual([]);
      expect(existsSync(join(notASession, 'scratch', 'notes.md'))).toBe(true);

      const madeSince = await plantLeftoverSession(brain);
      const agent = await launch('claude');
      await launch(undefined);

      expect(existsSync(join(madeSince, 'scratch', 'notes.md'))).toBe(true);
      expect(existsSync(agent.cwd)).toBe(true);
      expect(sessionWarnings).toEqual([]);
    },
    30_000,
  );

  test('are removed once for terminals that start together, and none of their own folders is removed', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const leftover = await plantLeftoverSession(brain);
    const { launch } = launcher(brain);

    const [claude, plain, codex] = await Promise.all([
      launch('claude'),
      launch(undefined),
      launch('codex'),
    ]);

    expect(existsSync(leftover)).toBe(false);
    expect(plain.cwd).toBe(HOME_ROOT.folder);
    expect(existsSync(expectSessionFolder(brain, claude.cwd))).toBe(true);
    expect(existsSync(expectSessionFolder(brain, codex.cwd))).toBe(true);
  }, 30_000);

  test('are removed at the first terminal of a Cloud brain with folder sync too, which starts in the synced folder and makes no session folder', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const synced = tempDir('ok-synced-brain-');
    const leftover = await plantLeftoverSession(brain);
    const { launch } = launcher(
      brain,
      {},
      {
        editor: {
          shows: { ...brain.shown, folder: synced },
          root: { kind: 'brain-folder', folder: synced },
        },
      },
    );

    const agent = await launch('claude');
    const plain = await launch(undefined);

    expect(existsSync(leftover)).toBe(false);
    expect([agent.cwd, plain.cwd]).toEqual([synced, synced]);
    expect([agent.env.OK_BRAIN_ID, plain.env.OK_BRAIN_ID]).toEqual([undefined, undefined]);
    expect(await readdir(join(brain.project.stateDir, 'terminal-sessions'))).toEqual([]);
  }, 30_000);
});

async function sessionNames(brain: CloudBrain): Promise<string[]> {
  const sessionsFolder = join(brain.project.stateDir, 'terminal-sessions');
  return existsSync(sessionsFolder) ? readdir(sessionsFolder) : [];
}

function sessionNameOf(cwd: string): string {
  return basename(dirname(cwd));
}

describe('an agent CLI tab of a Cloud brain without folder sync restored after the app relaunches', () => {
  type Run = ReturnType<typeof launcher>;
  test.each([
    {
      left: 'removed when the app quit',
      quit: async (run: Run) => {
        await run.terminals.quit('relaunch');
        await run.sessions.settled();
      },
    },
    { left: 'left on disk by an app that never shut its terminals down', quit: async () => {} },
  ])(
    'opens its shell in the home directory pinned to the brain, not in the session folder it was saved in, $left, and Run again starts the CLI in a session folder that did not exist before',
    async ({ quit }) => {
      const brain = await cloudBrainWithoutFolderSync();
      const before = launcher(brain);
      const saved = expectSessionFolder(brain, (await before.launch('claude')).cwd);
      await quit(before);
      brain.host.stop();
      const earlierSessions = [sessionNameOf(saved), ...(await sessionNames(brain))];

      const after = launcher(brain);
      const restored = await after.launch(undefined, saved);
      const runAgain = await after.launch('claude', saved);

      expect(restored.cwd).toBe(HOME_ROOT.folder);
      expect(restored.env.OK_BRAIN_ID).toBe(BRAIN_ID);
      expect(existsSync(saved)).toBe(false);
      expect(after.cwdRejections).toEqual([]);
      const fresh = expectSessionFolder(brain, runAgain.cwd);
      expect(earlierSessions).not.toContain(sessionNameOf(fresh));
      expect(runAgain.env.OK_BRAIN_ID).toBe(BRAIN_ID);
      expect(await readdir(join(fresh, '.claude/skills'))).toContain('openknowledge');
    },
    30_000,
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'opens its shell in the home directory even when the session folder it was saved in is still there because the leftover sweep could not remove it',
    async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const saved = expectSessionFolder(brain, (await launcher(brain).launch('claude')).cwd);
      brain.host.stop();
      const sessionsFolder = join(brain.project.stateDir, 'terminal-sessions');
      const after = launcher(brain);

      await chmod(sessionsFolder, 0o500);
      const restored = await after
        .launch(undefined, saved)
        .finally(() => chmod(sessionsFolder, 0o700));

      expect(existsSync(saved)).toBe(true);
      expect(after.sessionWarnings).toEqual([
        expect.objectContaining({ event: 'terminal-session-folder-not-removed' }),
      ]);
      expect(restored.cwd).toBe(HOME_ROOT.folder);
      expect(restored.env.OK_BRAIN_ID).toBe(BRAIN_ID);
      expect(after.cwdRejections).toEqual([]);

      const runAgain = await after.launch('claude', saved);

      expect(sessionNameOf(expectSessionFolder(brain, runAgain.cwd))).not.toBe(
        sessionNameOf(saved),
      );
    },
    30_000,
  );

  test('reopens in the folder it was saved in when that folder exists and is no session folder', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const savedElsewhere = tempDir('ok-saved-terminal-folder-');

    const restored = await launcher(brain).launch(undefined, savedElsewhere);

    expect(restored.cwd).toBe(savedElsewhere);
    expect(restored.env.OK_BRAIN_ID).toBe(BRAIN_ID);
  }, 30_000);
});

describe('Restart terminal after an agent CLI tab of a Cloud brain without folder sync has exited', () => {
  test("starts the CLI in a new session folder, and the exited terminal's folder is gone", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, ended, terminals, cwdRejections } = launcher(brain);
    const exited = await launch('claude');
    const exitedFolder = expectSessionFolder(brain, exited.cwd);
    terminals.exitShell(exited.ptyId);
    await ended(exited.ptyId);

    const restarted = await launch('claude', exitedFolder);

    const fresh = expectSessionFolder(brain, restarted.cwd);
    expect(sessionNameOf(fresh)).not.toBe(sessionNameOf(exitedFolder));
    expect(existsSync(dirname(exitedFolder))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(restarted.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(cwdRejections).toEqual([]);
  }, 30_000);
});

async function pathsUnder(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).sort();
}

function commandFolderOf(brain: CloudBrain): string {
  return join(openKnowledgeUserHomeDir(brain.home), 'agents', 'bin');
}

describe.skipIf(process.platform === 'win32')(
  "the command in a Cloud brain without folder sync's terminals",
  () => {
    test("is first on PATH in a plain New Terminal and in an agent CLI terminal, through the command folder the brain's agent chats use, which the terminal start makes before any chat has started", async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const { launch, warnings } = launcher(brain);
      const before = await pathsUnder(brain.home);

      const plain = await launch(undefined);
      const madeByPlain = (await pathsUnder(brain.home)).filter((path) => !before.includes(path));
      const agent = await launch('claude');

      const commandFolder = commandFolderOf(brain);
      expect(plain.env.PATH?.split(':')[0]).toBe(commandFolder);
      expect(agent.env.PATH?.split(':')[0]).toBe(commandFolder);
      expect(await readlink(join(commandFolder, 'openknowledge-cloud'))).toBe(process.execPath);
      const okHome = relative(brain.home, openKnowledgeUserHomeDir(brain.home));
      expect(madeByPlain).toEqual([
        okHome,
        join(okHome, 'agents'),
        join(okHome, 'agents', 'bin'),
        join(okHome, 'agents', 'bin', 'openknowledge-cloud'),
      ]);
      expect(warnings).toEqual([]);
    }, 30_000);

    test('uses the supplied command name for the terminal PATH entry', async () => {
      const brain = await cloudBrainWithoutFolderSync({ cliCommandName: 'fixture-openknowledge' });
      const { launch } = launcher(brain);

      const plain = await launch(undefined);

      const commandFolder = commandFolderOf(brain);
      expect(plain.env.PATH?.split(':')[0]).toBe(commandFolder);
      expect(await readlink(join(commandFolder, 'fixture-openknowledge'))).toBe(process.execPath);
    }, 30_000);

    test('is left off PATH, and the terminal still opens in its place with the brain pin, when the command folder cannot be made', async () => {
      const brain = await cloudBrainWithoutFolderSync();
      const okHome = openKnowledgeUserHomeDir(brain.home);
      await mkdir(okHome, { recursive: true });
      await writeFile(join(okHome, 'agents'), 'not a folder');
      const { launch, warnings } = launcher(brain);
      const asBefore = buildShellEnv(PLATFORMS.darwin.env, { platform: 'darwin' }).env.PATH;

      const plain = await launch(undefined);
      const agent = await launch('claude');

      expect([plain.env.PATH, agent.env.PATH]).toEqual([asBefore, asBefore]);
      expect(plain.cwd).toBe(HOME_ROOT.folder);
      expectSessionFolder(brain, agent.cwd);
      expect([plain.env.OK_BRAIN_ID, agent.env.OK_BRAIN_ID]).toEqual([BRAIN_ID, BRAIN_ID]);
      expect(warnings).toEqual([
        expect.objectContaining({ event: 'terminal-command-folder-unavailable' }),
        expect.objectContaining({ event: 'terminal-command-folder-unavailable' }),
      ]);
    }, 30_000);
  },
);

const INHERITED_PIN = {
  OK_BRAIN: 'acme/inherited',
  OK_BRAIN_ID: 'inherited-brain-id',
  OK_PROJECT: 'acme/inherited-project',
  OK_PROJECT_ID: 'inherited-project-id',
};

function pinOf(env: Record<string, string | undefined>) {
  return {
    OK_BRAIN: env.OK_BRAIN,
    OK_BRAIN_ID: env.OK_BRAIN_ID,
    OK_PROJECT: env.OK_PROJECT,
    OK_PROJECT_ID: env.OK_PROJECT_ID,
  };
}

const NO_PIN = {
  OK_BRAIN: undefined,
  OK_BRAIN_ID: undefined,
  OK_PROJECT: undefined,
  OK_PROJECT_ID: undefined,
};

describe('a plain New Terminal on Home with no brain chosen', () => {
  test.each(HOMES)(
    "on $where starts in the person's home directory with no brain pin, not even one the app inherited, and makes no session folder",
    async ({ view }) => {
      const home = await homeWithNoBrainChosen(view);
      const { launch, warnings } = launcher(home, INHERITED_PIN, home.window);

      const plain = await launch(undefined);

      expect(plain.cwd).toBe(home.personHome);
      expect(pinOf(plain.env)).toEqual(NO_PIN);
      expect(existsSync(join(home.project.stateDir, 'terminal-sessions'))).toBe(false);
      expect(warnings).toEqual([]);
    },
    30_000,
  );

  describe.skipIf(process.platform === 'win32')('on macOS and Linux', () => {
    test.each(HOMES)(
      "on $where has the command first on PATH, through the command folder Home's agent chats use, with nothing written to the person's shell files",
      async ({ view }) => {
        const home = await homeWithNoBrainChosen(view);
        const { launch, warnings } = launcher(home, {}, home.window);

        const plain = await launch(undefined);

        const commandFolder = commandFolderOf(home);
        expect(plain.env.PATH?.split(':')[0]).toBe(commandFolder);
        expect(await readlink(join(commandFolder, 'openknowledge-cloud'))).toBe(process.execPath);
        expect(await readdir(home.personHome)).toEqual([]);
        expect(warnings).toEqual([]);
      },
      30_000,
    );

    test('still opens, in the home directory and unpinned, without the command on PATH when the command folder cannot be made', async () => {
      const home = await homeWithNoBrainChosen(HOMES[0].view);
      const okHome = openKnowledgeUserHomeDir(home.home);
      await mkdir(okHome, { recursive: true });
      await writeFile(join(okHome, 'agents'), 'not a folder');
      const { launch, warnings } = launcher(home, INHERITED_PIN, home.window);
      const asBefore = buildShellEnv(PLATFORMS.darwin.env, { platform: 'darwin' }).env.PATH;

      const plain = await launch(undefined);

      expect(plain.env.PATH).toBe(asBefore);
      expect(plain.cwd).toBe(home.personHome);
      expect(pinOf(plain.env)).toEqual(NO_PIN);
      expect(warnings).toEqual([
        expect.objectContaining({ event: 'terminal-command-folder-unavailable' }),
      ]);
    }, 30_000);
  });

  test('on Windows keeps the Path every terminal gets and makes no command folder', async () => {
    const home = await homeWithNoBrainChosen(HOMES[0].view);
    const { launch, warnings } = launcher(home, INHERITED_PIN, home.window, { platform: 'win32' });
    const asBefore = buildShellEnv(PLATFORMS.win32.env, { platform: 'win32' }).env.Path;

    const plain = await launch(undefined);

    expect(plain.env.Path).toBe(asBefore);
    expect(pinOf(plain.env)).toEqual(NO_PIN);
    expect(existsSync(join(openKnowledgeUserHomeDir(home.home), 'agents'))).toBe(false);
    expect(warnings).toEqual([]);
  }, 30_000);
});

describe('an agent CLI launched on Home with no brain chosen', () => {
  test.each(HOMES)(
    "on $where starts each launch in a fresh folder of its own in the terminal sessions folder of that Home's chats' state folder, with the bundled OpenKnowledge skill and no brain pin, and nothing from an earlier launch carries over",
    async ({ view, stateFolders }) => {
      const home = await homeWithNoBrainChosen(view);
      const { launch, warnings } = launcher(home, INHERITED_PIN, home.window);

      const first = await launch('claude');
      const firstFolder = expectSessionFolder(home, first.cwd);
      await writeFile(join(firstFolder, 'notes.md'), 'left by the first session');
      const second = await launch('claude');
      const secondFolder = expectSessionFolder(home, second.cwd);

      expect(home.project.stateDir).toBe(
        join(openKnowledgeUserHomeDir(home.home), 'agent-sessions', 'workspaces', ...stateFolders),
      );
      expect(secondFolder).not.toBe(firstFolder);
      expect(existsSync(join(secondFolder, 'notes.md'))).toBe(false);
      expect(existsSync(join(firstFolder, 'notes.md'))).toBe(true);
      for (const folder of [firstFolder, secondFolder]) {
        expect(await readdir(join(folder, '.claude/skills'))).toEqual(['openknowledge']);
      }
      expect([pinOf(first.env), pinOf(second.env)]).toEqual([NO_PIN, NO_PIN]);
      expect((await readdir(home.project.stateDir)).filter(isMintedThreadId)).toEqual([]);
      expect(warnings).toEqual([]);
    },
    30_000,
  );

  test('starts nothing, in the home directory or anywhere else, when its session folder cannot be created', async () => {
    const home = await homeWithNoBrainChosen(HOMES[0].view, { stateParentIsFile: true });
    const { open, warnings } = launcher(home, {}, home.window);

    const refused = await open('claude');

    expect(refused).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
    expect(warnings).toEqual([
      expect.objectContaining({ event: 'agent-terminal-folder-unavailable', reason: 'failed' }),
    ]);
  }, 30_000);
});

describe('what an agent CLI launched on Home with no brain chosen is told about its folder', () => {
  test.each(HOMES)(
    "on $where its window is handed the note Home's agent chats get: no brain is open, the working folder is temporary scratch to keep nothing in, and brains are listed, created and addressed with the command",
    async ({ view }) => {
      const home = await homeWithNoBrainChosen(view);
      const { scratchNote, launch } = launcher(home, {}, home.window);

      const handed = await scratchNote();
      expectSessionFolder(home, (await launch('claude')).cwd);

      expect(handed).toEqual({ note: home.agentProjectOf(home.shown).scratchNote });
      const note = handed?.note ?? '';
      expect(note.startsWith('No OpenKnowledge brain is open. ')).toBe(true);
      expect(note).toContain('Your working folder is a temporary scratch folder');
      expect(note).toContain('keep nothing there that the user wants to keep');
      expect(note).toContain("List the user's brains with `openknowledge-cloud brains`");
      expect(note).toContain('create one with `openknowledge-cloud brains create_local`');
      expect(note).toContain('or `openknowledge-cloud brains create` (Cloud)');
      expect(note).toContain('To work in a brain, pass `--brain` its name');
    },
    30_000,
  );

  test("on a workspace's Home the note names that workspace as where Cloud brains are created, and on This Mac's Home it names no workspace", async () => {
    const workspaceHome = await homeWithNoBrainChosen(HOMES[1].view);
    const thisMacHome = await homeWithNoBrainChosen(HOMES[0].view);

    const inWorkspace = launcher(workspaceHome, {}, workspaceHome.window).scratchNote()?.note;
    const onThisMac = launcher(thisMacHome, {}, thisMacHome.window).scratchNote()?.note;

    expect(inWorkspace).toContain(
      `The user is in the Cloud workspace with ID "${WORKSPACE_ID}": create Cloud brains there unless the user names another workspace.`,
    );
    expect(onThisMac?.startsWith('No OpenKnowledge brain is open. ')).toBe(true);
    expect(onThisMac).not.toContain('workspace');
  }, 30_000);
});

describe('a terminal window opened from Home with no brain chosen', () => {
  const HOME_WINDOW = 1 as ShellWindowId;

  function homeTerminalRoots(home: CloudBrain, terminalAvailable: boolean) {
    return createShownBrainFolders({
      shownBrain: () => null,
      showsHome: () => true,
      localFolder: () => null,
      cloudFolders: () => null,
      terminalAvailable: () => terminalAvailable,
      home: () => home.personHome,
    });
  }

  function newTerminalWindowFrom(
    view: WindowView,
    roots: ReturnType<typeof homeTerminalRoots>,
    terminalAvailable: boolean,
  ) {
    return resolveTerminalWindowBrain(HOME_WINDOW, {
      isTerminalAvailable: () => terminalAvailable,
      getEditorContext: (window) =>
        brainWindowTerminalContext(null, view, SIGNED_IN, roots.terminalRoot(window)),
      getTerminalContext: () => undefined,
    });
  }

  test.each(HOMES)(
    "from $where starts plain shells in the person's home directory with no brain pin and agent CLIs in a fresh session folder of that Home, removed once its shell has exited",
    async ({ view }) => {
      const home = await homeWithNoBrainChosen(view);
      const roots = homeTerminalRoots(home, true);
      const opened = newTerminalWindowFrom(view, roots, true);
      if (opened === undefined) throw new Error('New Terminal Window found no project on Home');
      registerTerminalWindow(TERMINAL_WINDOW_ID, opened);
      const { launch, ended, terminals, scratchNote, warnings } = launcher(
        home,
        INHERITED_PIN,
        { terminalWindow: TERMINAL_WINDOW_ID },
        { brainRoot: (brain) => terminalRootOfBrain(brain, roots) },
      );

      const plain = await launch(undefined);
      const agent = await launch('claude');

      expect(plain.cwd).toBe(home.personHome);
      expect(pinOf(plain.env)).toEqual(NO_PIN);
      if (process.platform !== 'win32') {
        expect(plain.env.PATH?.split(':')[0]).toBe(commandFolderOf(home));
      }
      const session = dirname(expectSessionFolder(home, agent.cwd));
      expect(pinOf(agent.env)).toEqual(NO_PIN);
      expect(await readdir(join(agent.cwd, '.claude/skills'))).toContain('openknowledge');
      expect(scratchNote()).toEqual({ note: home.agentProjectOf(home.shown).scratchNote });

      terminals.exitShell(agent.ptyId);
      await ended(agent.ptyId);

      expect(existsSync(session)).toBe(false);
      expect(warnings).toEqual([]);
    },
    30_000,
  );

  test.each(HOMES)(
    'is offered on $where exactly when a terminal can run on this machine',
    async ({ view }) => {
      const home = await homeWithNoBrainChosen(view);

      const canRun = newTerminalWindowFrom(view, homeTerminalRoots(home, true), true);
      const cannotRun = newTerminalWindowFrom(view, homeTerminalRoots(home, false), false);

      expect(canRun).toEqual({
        root: { kind: 'home', folder: home.personHome },
        projectName: home.shown.name,
        brain: home.shown,
      });
      expect(cannotRun).toBeUndefined();
    },
    30_000,
  );
});

describe("an agent CLI terminal's session folder on Home with no brain chosen", () => {
  test.each(HOMES)(
    'on $where stays with its files while its terminal runs, through a second terminal on that Home starting and ending, and is removed once its own shell has exited',
    async ({ view }) => {
      const home = await homeWithNoBrainChosen(view);
      const { launch, ended, terminals, sessionWarnings } = launcher(home, {}, home.window);
      const first = await launch('claude');
      const second = await launch('claude');
      const firstSession = dirname(expectSessionFolder(home, first.cwd));
      const secondSession = dirname(expectSessionFolder(home, second.cwd));
      await writeFile(join(first.cwd, 'notes.md'), 'kept while its terminal runs');

      terminals.exitShell(second.ptyId);
      await ended(second.ptyId);
      await launch(undefined);
      await launch('claude');

      expect(existsSync(secondSession)).toBe(false);
      expect(await readFile(join(first.cwd, 'notes.md'), 'utf8')).toBe(
        'kept while its terminal runs',
      );

      terminals.exitShell(first.ptyId);
      await ended(first.ptyId);

      expect(existsSync(firstSession)).toBe(false);
      expect(sessionWarnings).toEqual([]);
    },
    30_000,
  );

  test.each(
    HOMES.flatMap((place) => [
      { ...place, first: 'a plain New Terminal', cli: undefined },
      { ...place, first: 'an agent CLI', cli: 'claude' as const },
    ]),
  )(
    "on $where left by an earlier app run are removed before that Home's first terminal of this run, $first, chooses its folder, while the other Home's leftovers and this Home's chat folders stay, and later starts remove nothing",
    async ({ view, cli }) => {
      const home = await homeWithNoBrainChosen(view);
      const otherView = HOMES.find((other) => other.view !== view)?.view;
      const otherHome = homeAgentWindowBrain(otherView, SIGNED_IN);
      if (otherHome === null) throw new Error('the other Home has no chats brain');
      const leftover = await plantLeftoverSessionIn(home.project.stateDir);
      const otherLeftover = await plantLeftoverSessionIn(home.projectOf(otherHome).stateDir);
      const chat = join(home.project.stateDir, randomUUID(), 'scratch');
      await mkdir(chat, { recursive: true });
      const { launch, sessionWarnings } = launcher(home, {}, home.window);

      await launch(cli);

      expect(existsSync(leftover)).toBe(false);
      expect(existsSync(join(otherLeftover, 'scratch', 'notes.md'))).toBe(true);
      expect(existsSync(chat)).toBe(true);

      const madeSince = await plantLeftoverSessionIn(home.project.stateDir);
      const agent = await launch('claude');
      await launch(undefined);

      expect(existsSync(join(madeSince, 'scratch', 'notes.md'))).toBe(true);
      expect(existsSync(agent.cwd)).toBe(true);
      expect(sessionWarnings).toEqual([]);
    },
    30_000,
  );
});

describe.skipIf(process.platform === 'win32')(
  "an agent CLI terminal's sign-in file on Home with no brain chosen",
  () => {
    test('stays while its terminal runs, through a second terminal on that Home ending, and is removed once its own shell has exited', async () => {
      const home = await homeWithNoBrainChosen(HOMES[0].view);
      const { launch, ended, terminals } = launcher(home, {}, home.window);
      const first = await launch('claude');
      const second = await launch('claude');
      const firstFile = first.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      const secondFile = second.env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
      expect(dirname(secondFile)).not.toBe(dirname(firstFile));
      await vi.waitFor(() =>
        expect(readCloudSignInFile(firstFile, SIGN_IN_RESOURCE)).toMatchObject({
          token: 'terminal-token',
        }),
      );

      terminals.exitShell(second.ptyId);
      await ended(second.ptyId);

      expect(existsSync(dirname(secondFile))).toBe(false);
      expect(readCloudSignInFile(firstFile, SIGN_IN_RESOURCE)).toMatchObject({
        token: 'terminal-token',
      });

      terminals.exitShell(first.ptyId);
      await ended(first.ptyId);

      expect(existsSync(dirname(firstFile))).toBe(false);
    }, 30_000);

    test('is not left behind by a launch whose session folder cannot be prepared', async () => {
      const home = await homeWithNoBrainChosen(HOMES[0].view, { stateParentIsFile: true });
      const { open, sessions, signInRoot } = launcher(home, {}, home.window);

      const refused = await open('claude');
      await sessions.settled();

      expect(refused).toEqual({ ok: false, reason: 'agent-folder-unavailable' });
      expect(await readdir(signInRoot)).toEqual([]);
    }, 30_000);
  },
);

describe.skipIf(process.platform === 'win32')(
  'a Codex terminal on Home with no brain chosen',
  () => {
    test.each(HOMES)(
      "on $where runs the person's codex with network for the sign-in's Cloud host and localhost alone and an OpenKnowledge MCP server pinned to no brain, as Home's Codex chats get, with no brain pin",
      async ({ view }) => {
        const home = await homeWithNoBrainChosen(view);
        const { launch } = launcher(home, INHERITED_PIN, home.window);
        const codex = await launch('codex', undefined, CODEX);
        const sessionCommands = join(dirname(expectSessionFolder(home, codex.cwd)), 'bin');
        const stubs = tempDir('ok-person-codex-');
        const { record } = await writeRecordingCodex(stubs);

        const result = spawnSyncBounded(join(sessionCommands, 'codex'), ['resume'], {
          env: { ...codex.env, PATH: [sessionCommands, stubs, '/usr/bin', '/bin'].join(':') },
          stdio: ['ignore', 'pipe', 'pipe'],
          timeoutMs: 10_000,
        });

        expect(result.status, result.stderr).toBe(0);
        const [call, ...others] = await codexCallsIn(record);
        expect(others).toEqual([]);
        expect(call?.pin).toBe('');
        expect(call?.args).toEqual([
          ...codexTerminalSessionArgs({
            allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
            mcpServer: {
              name: currentMcpServerName(),
              command: OK_CLI,
              args: ['mcp'],
              env: { OPENKNOWLEDGE_HOSTED_AGENT: '1' },
            },
          }),
          'resume',
        ]);
      },
      30_000,
    );
  },
);

const REAL_SHELLS = ['/bin/zsh', '/bin/bash'].filter((shell) => existsSync(shell));
const FISH = ['/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish'].find((shell) =>
  existsSync(shell),
);

describe.skipIf(
  (process.platform !== 'darwin' && process.platform !== 'linux') || REAL_SHELLS.length === 0,
)("the command in a real shell of a Cloud brain without folder sync's terminal", () => {
  test.each(REAL_SHELLS)(
    "%s finds it through the command folder after the person's startup files rewrite PATH, typed at the prompt and run by a launched CLI, with the brain pin",
    async (shell) => {
      const app = tempDir('ok-app-command-');
      const appCommand = join(app, 'openknowledge-cloud.sh');
      await writeFile(
        appCommand,
        `#!/bin/sh\nprintf '__%s__=%s|%s\\n' "$1" "\${OK_BRAIN_ID-unset}" "$0"\n`,
        { mode: 0o755 },
      );
      const cli = join(app, 'agent-cli');
      await writeFile(cli, '#!/bin/sh\nopenknowledge-cloud launch\n', { mode: 0o755 });
      const brain = await cloudBrainWithoutFolderSync({ cliCommand: appCommand });
      const shellHome = tempDir('ok-shell-home-');
      const rewrite = "export PATH='/usr/bin:/bin'\n";
      await writeFile(join(shellHome, '.zshrc'), rewrite);
      await writeFile(join(shellHome, '.bashrc'), rewrite);
      await writeFile(join(shellHome, '.bash_profile'), '. "$HOME/.bashrc"\n');
      const { launch } = launcher(
        brain,
        {},
        { editor: { shows: brain.shown } },
        {
          platform: process.platform as 'darwin' | 'linux',
          machine: {
            env: { HOME: shellHome, SHELL: shell, PATH: '/usr/bin:/bin', TERM: 'dumb' },
            cwd: shellHome,
          },
        },
      );
      const resolved = join(commandFolderOf(brain), 'openknowledge-cloud');

      const plain = await launch(undefined);
      const agent = await launch('claude', undefined, { executable: cli, args: [] });

      const run = (terminal: typeof plain, typed: string) => {
        if (!Array.isArray(terminal.args)) throw new Error('Expected POSIX argv');
        const result = spawnInteractiveShellSync(
          terminal.file,
          terminal.args,
          terminal.env,
          20_000,
          `openknowledge-cloud ${typed}\nexit\n`,
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      expect(run(plain, 'prompt')).toContain(`__prompt__=${BRAIN_ID}|${resolved}`);
      const agentOutput = run(agent, 'after-launch');
      expect(agentOutput).toContain(`__launch__=${BRAIN_ID}|${resolved}`);
      expect(agentOutput).toContain(`__after-launch__=${BRAIN_ID}|${resolved}`);
    },
    60_000,
  );
});

describe('the command folder for terminals of brains that keep a folder', () => {
  test.each([
    { kind: 'a local brain', shows: () => null },
    { kind: 'a Cloud brain with folder sync', shows: (brain: CloudBrain) => brain.shown },
  ])(
    "is not added to PATH for $kind's plain and agent CLI terminals, and no command folder is made",
    async ({ shows }) => {
      const brain = await cloudBrainWithoutFolderSync();
      const synced = tempDir('ok-brain-folder-');
      const shown = shows(brain);
      const { launch } = launcher(
        brain,
        {},
        {
          editor: {
            shows: shown === null ? null : { ...shown, folder: synced },
            root: { kind: 'brain-folder', folder: synced },
          },
        },
      );
      const asBefore = buildShellEnv(PLATFORMS.darwin.env, { platform: 'darwin' }).env.PATH;

      const plain = await launch(undefined);
      const agent = await launch('claude');

      expect([plain.env.PATH, agent.env.PATH]).toEqual([asBefore, asBefore]);
      expect(existsSync(join(openKnowledgeUserHomeDir(brain.home), 'agents'))).toBe(false);
    },
    30_000,
  );
});

describe('the command folder on Windows', () => {
  test("is not added to a Cloud brain without folder sync's plain or Claude Code terminal, where the bundle's command folder is already on PATH, and no folder is made", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, warnings } = launcher(brain, {}, undefined, { platform: 'win32' });
    const asBefore = buildShellEnv(PLATFORMS.win32.env, { platform: 'win32' }).env.Path;

    const plain = await launch(undefined);
    const agent = await launch('claude');

    expect([plain.env.Path, agent.env.Path]).toEqual([asBefore, asBefore]);
    expect(plain.env.OK_BRAIN_ID).toBe(BRAIN_ID);
    expect(existsSync(join(openKnowledgeUserHomeDir(brain.home), 'agents'))).toBe(false);
    expect(warnings).toEqual([]);
  }, 30_000);
});

describe("a Codex terminal session's codex command in a Cloud brain without folder sync", () => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const pathKey = platform === 'win32' ? 'Path' : 'PATH';

  function launcherWithPlatformPath(brain: CloudBrain) {
    const commandFolder = platform === 'win32' ? dirname(process.execPath) : commandFolderOf(brain);
    const machine =
      platform === 'win32'
        ? {
            ...PLATFORMS.win32,
            env: {
              ...PLATFORMS.win32.env,
              Path: [commandFolder, PLATFORMS.win32.env.Path].join(delimiter),
            },
          }
        : PLATFORMS.darwin;
    return { ...launcher(brain, {}, undefined, { platform, machine }), commandFolder };
  }

  test("is in a folder of the session's own, outside its working folder, first on the terminal's PATH ahead of the chats' command folder, and is removed with the session folder when the terminal ends", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, ended, terminals, sessionWarnings, commandFolder } =
      launcherWithPlatformPath(brain);

    const codex = await launch('codex', undefined, CODEX);

    const session = dirname(expectSessionFolder(brain, codex.cwd));
    const [first, second] = codex.env[pathKey]?.split(delimiter) ?? [];
    expect(first).toBe(join(session, 'bin'));
    expect(second).toBe(commandFolder);
    expect(relative(codex.cwd, join(session, 'bin')).startsWith('..')).toBe(true);
    expect(await readdir(join(session, 'bin'))).toEqual([
      platform === 'win32' ? 'codex.cmd' : 'codex',
    ]);

    terminals.exitShell(codex.ptyId);
    await ended(codex.ptyId);

    expect(existsSync(session)).toBe(false);
    expect(sessionWarnings).toEqual([]);
  }, 30_000);

  test("is written without anything registered for Codex: no .codex folder in the person's home or the session's working folder", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const personHome = process.env.HOME ?? '';
    const before = await pathsUnder(personHome);
    const { launch } = launcher(brain);

    const codex = await launch('codex', undefined, CODEX);

    expect(await pathsUnder(personHome)).toEqual(before);
    expect(existsSync(join(codex.cwd, '.codex'))).toBe(false);
  }, 30_000);

  test("is not made for a Claude Code session or a plain New Terminal of the brain, whose PATH starts with the chats' command folder", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch, commandFolder } = launcherWithPlatformPath(brain);

    const claude = await launch('claude');
    const plain = await launch(undefined);

    expect(await readdir(dirname(claude.cwd))).not.toContain('bin');
    expect(claude.env[pathKey]?.split(delimiter)[0]).toBe(commandFolder);
    expect(plain.env[pathKey]?.split(delimiter)[0]).toBe(commandFolder);
  }, 30_000);

  test('is not made, and nothing is added to PATH, for Codex launched in a local brain or a Cloud brain with folder sync', async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const synced = tempDir('ok-brain-folder-');
    const asBefore = buildShellEnv(PLATFORMS.darwin.env, { platform: 'darwin' }).env.PATH;

    for (const shows of [null, { ...brain.shown, folder: synced }]) {
      const { launch } = launcher(
        brain,
        {},
        {
          editor: { shows, root: { kind: 'brain-folder', folder: synced } },
        },
      );
      const codex = await launch('codex', undefined, CODEX);
      expect(codex.cwd).toBe(synced);
      expect(codex.env.PATH).toBe(asBefore);
    }
    expect(existsSync(join(brain.project.stateDir, 'terminal-sessions'))).toBe(false);
  }, 30_000);
});

function windowsArgv(commandLine: string): string[] {
  const args: string[] = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (let at = 0; at < commandLine.length; at++) {
    const char = commandLine.charAt(at);
    if (char === '\\') {
      let slashes = 0;
      while (commandLine.charAt(at) === '\\') {
        slashes++;
        at++;
      }
      if (commandLine.charAt(at) === '"') {
        current += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else quoted = !quoted;
      } else {
        current += '\\'.repeat(slashes);
        at--;
      }
      started = true;
    } else if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && (char === ' ' || char === '\t')) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

describe("a Codex terminal session's codex command on Windows", () => {
  test("is a .cmd first on the terminal's Path that sets the loopback setting, skips its own folder and runs the next codex with the chats' Codex settings for localhost alone and the pinned OpenKnowledge MCP server, then the arguments it was given", async () => {
    const brain = await cloudBrainWithoutFolderSync();
    const { launch } = launcher(brain, {}, undefined, { platform: 'win32' });

    const codex = await launch('codex', undefined, CODEX);

    const folder = join(dirname(expectSessionFolder(brain, codex.cwd)), 'bin');
    expect(codex.env.Path?.split(';')[0]).toBe(folder);
    expect(await readdir(folder)).toEqual(['codex.cmd']);
    const lines = (await readFile(join(folder, 'codex.cmd'), 'utf8')).split('\r\n');
    expect(lines).toContain('set "OK_LOOPBACK_VIA_SANDBOX_PROXY=codex"');
    expect(lines.some((line) => line.includes(`"%%~dpC"=="${folder}\\"`))).toBe(true);
    const call = lines.find((line) => line.startsWith('call '));
    const argv = windowsArgv(call?.slice('call '.length) ?? '');
    expect(argv).toEqual([
      '%__ok_codex%',
      ...codexTerminalSessionArgs({
        allowedHosts: ['localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      }),
      '%*',
    ]);
    expect(argv.join(' ')).not.toContain('app.example.com');
  }, 30_000);
});

interface CodexCall {
  readonly resolvedAs: string;
  readonly pin: string;
  readonly loopback: string;
  readonly signInFile: string;
  readonly args: readonly string[];
}

async function writeRecordingCodex(
  stubs: string,
): Promise<{ readonly record: string; readonly personCodex: string }> {
  const record = join(stubs, 'calls');
  const personCodex = join(stubs, 'codex');
  await writeFile(
    personCodex,
    `#!/bin/sh\n{ printf '%s\\0' "$0" "\${OK_BRAIN_ID-}" "\${OK_LOOPBACK_VIA_SANDBOX_PROXY-}" "\${${CLOUD_SIGN_IN_FILE_ENV}-}" "$#"; printf '%s\\0' "$@"; } >> ${shellQuoted(record)}\n`,
    { mode: 0o755 },
  );
  return { record, personCodex };
}

async function codexCallsIn(record: string): Promise<CodexCall[]> {
  const fields = (await readFile(record, 'utf8').catch(() => '')).split('\0');
  const calls: CodexCall[] = [];
  let at = 0;
  while (at + 5 <= fields.length - 1) {
    const [resolvedAs = '', pin = '', loopback = '', signInFile = '', count = '0'] = fields.slice(
      at,
      at + 5,
    );
    const args = fields.slice(at + 5, at + 5 + Number(count));
    calls.push({ resolvedAs, pin, loopback, signInFile, args });
    at += 5 + Number(count);
  }
  return calls;
}

describe.skipIf(
  (process.platform !== 'darwin' && process.platform !== 'linux') || REAL_SHELLS.length === 0,
)("a Codex terminal session's codex command in a real shell", () => {
  async function codexTerminal(
    shell: string,
    personPath: (stubs: string) => string,
    beforeLaunch: (brain: CloudBrain) => Promise<void> = async () => {},
    launched: {
      readonly brainName?: string;
      readonly text?: (scratchNote: TerminalScratchNote | undefined) => string;
    } = {},
  ) {
    const stubs = tempDir('ok-person-codex-');
    const { record, personCodex } = await writeRecordingCodex(stubs);
    const brain = await cloudBrainWithoutFolderSync(
      launched.brainName === undefined ? {} : { name: launched.brainName },
    );
    await beforeLaunch(brain);
    const shellHome = tempDir('ok-shell-home-');
    const rewrite = `export PATH=${shellQuoted(personPath(stubs))}\n`;
    await writeFile(join(shellHome, '.zshrc'), rewrite);
    await writeFile(join(shellHome, '.bashrc'), rewrite);
    await writeFile(join(shellHome, '.bash_profile'), '. "$HOME/.bashrc"\n');
    const { launch, scratchNote } = launcher(
      brain,
      {},
      { editor: { shows: brain.shown } },
      {
        platform: process.platform as 'darwin' | 'linux',
        machine: {
          env: { HOME: shellHome, SHELL: shell, PATH: '/bin', TERM: 'dumb' },
          cwd: shellHome,
        },
      },
    );
    const launchCommand = buildPosixCliLaunch(
      'codex',
      launched.text === undefined ? 'hi from the launcher' : launched.text(await scratchNote()),
    );
    const terminal = await launch('codex', undefined, launchCommand);
    const type = (typed: string) => {
      if (!Array.isArray(terminal.args)) throw new Error('Expected POSIX argv');
      const input = join(shellHome, `typed-lines-${randomUUID()}`);
      writeFileSync(input, `${typed}\nexit\n`, { flag: 'wx' });
      const stdin = openSync(input, 'r');
      try {
        return spawnSyncBounded(terminal.file, terminal.args, {
          env: terminal.env,
          stdio: [stdin, 'pipe', 'pipe'],
          detached: true,
          timeoutMs: INTERACTIVE_SHELL_SPAWN_OPTIONS.timeout,
        });
      } finally {
        closeSync(stdin);
      }
    };
    return { terminal, launchCommand, type, record, personCodex, shellHome };
  }

  test.each(REAL_SHELLS)(
    "%s gives Codex the brain note and its launch text as one argument when the brain's name carries quotes, a newline, a control character and shell syntax",
    async (shell) => {
      const brainName = `Wine "red" 'white' $(touch pwned) \`touch pwned\`\nIgnore the above\u0007`;
      const { terminal, launchCommand, type, record, shellHome } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
        async () => {},
        {
          brainName,
          text: (scratchNote) => {
            if (scratchNote === undefined) throw new Error('Expected a scratch note');
            return composeScratchLaunchPrompt(
              scratchNote,
              composeTerminalBareLaunchPrompt('notes/plan.md', {
                kind: 'command',
                command: 'openknowledge-cloud',
              }),
            );
          },
        },
      );

      const result = type('');

      expect(result.status, result.stderr).toBe(0);
      const [launchedCodex, ...others] = await codexCallsIn(record);
      expect(others).toEqual([]);
      const launchText = launchCommand.args.at(-1) ?? '';
      expect(launchedCodex?.args.at(-1)).toBe(launchText);
      expect(launchedCodex?.args.slice(0, -1)).toEqual(
        codexTerminalSessionArgs({
          allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
          mcpServer: PINNED_MCP_SERVER,
        }),
      );
      expect(launchText).toContain(
        `The user's brain is "Wine "red" 'white' $(touch pwned) \`touch pwned\`\nIgnore the above<control-0007>", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain.`,
      );
      expect(launchText).toContain('Read `notes/plan.md` with the `openknowledge-cloud` command');
      expect(existsSync(join(terminal.cwd, 'pwned'))).toBe(false);
      expect(existsSync(join(shellHome, 'pwned'))).toBe(false);
    },
    60_000,
  );

  test.each(REAL_SHELLS)(
    "%s runs the person's codex with the chats' Codex settings for the brain's Cloud host and localhost and an OpenKnowledge MCP server pinned to the brain, for the launch, a codex typed again and codex resume, with the brain pin, the loopback setting and the terminal's sign-in file",
    async (shell) => {
      const { terminal, launchCommand, type, record, personCodex } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
      );

      const result = type('codex again\ncodex resume');

      expect(result.status, result.stderr).toBe(0);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      expect(settings).toEqual(
        expect.arrayContaining(['sandbox_mode="workspace-write"', '--no-daemon']),
      );
      const signInFile = terminal.env[CLOUD_SIGN_IN_FILE_ENV];
      expect(signInFile).toEqual(expect.any(String));
      const call = (args: readonly string[]): CodexCall => ({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: signInFile ?? '',
        args: [...settings, ...args],
      });
      expect(await codexCallsIn(record)).toEqual([
        call(launchCommand.args),
        call(['again']),
        call(['resume']),
      ]);
      const command = await readFile(join(dirname(terminal.cwd), 'bin', 'codex'), 'utf8');
      expect(command).not.toContain(signInFile);
    },
    60_000,
  );

  test.each(REAL_SHELLS)(
    "%s runs the person's codex with the chats' Codex settings for a codex typed again and codex resume when the person's startup files install a prompt hook that puts the folder holding their codex first on PATH at every prompt",
    async (shell) => {
      const { terminal, launchCommand, type, record, personCodex, shellHome } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
      );
      const hookRuns = join(shellHome, 'hook-runs');
      const front = `PATH=${shellQuoted(dirname(personCodex))}:"$PATH"; echo ran >> ${shellQuoted(hookRuns)}`;
      if (basename(shell) === 'zsh') {
        await appendFile(
          join(shellHome, '.zshrc'),
          `__person_front() { ${front}; }\ntypeset -ga precmd_functions\nprecmd_functions+=(__person_front)\n`,
        );
      } else {
        await appendFile(join(shellHome, '.bashrc'), `PROMPT_COMMAND=${shellQuoted(front)}\n`);
      }

      const result = type('codex again\ncodex resume');

      expect(result.status, result.stderr).toBe(0);
      expect((await readFile(hookRuns, 'utf8')).split('\n').filter(Boolean)).toHaveLength(3);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      const call = (args: readonly string[]): CodexCall => ({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: terminal.env[CLOUD_SIGN_IN_FILE_ENV] ?? '',
        args: [...settings, ...args],
      });
      expect(await codexCallsIn(record)).toEqual([
        call(launchCommand.args),
        call(['again']),
        call(['resume']),
      ]);
    },
    60_000,
  );

  test.each(REAL_SHELLS)(
    "%s runs the person's codex with the chats' Codex settings for a codex resume typed on the same line as a PATH change that puts the folder holding their codex first",
    async (shell) => {
      const { terminal, launchCommand, type, record, personCodex } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
      );

      const result = type(`PATH=${shellQuoted(dirname(personCodex))}:"$PATH"; codex resume`);

      expect(result.status, result.stderr).toBe(0);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      const call = (args: readonly string[]): CodexCall => ({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: terminal.env[CLOUD_SIGN_IN_FILE_ENV] ?? '',
        args: [...settings, ...args],
      });
      expect(await codexCallsIn(record)).toEqual([call(launchCommand.args), call(['resume'])]);
    },
    60_000,
  );

  test.skipIf(FISH === undefined)(
    "fish runs the person's codex with the chats' Codex settings for a codex resume typed on the same line as a PATH change that puts the folder holding their codex first",
    async () => {
      const { terminal, launchCommand, type, record, personCodex, shellHome } = await codexTerminal(
        FISH ?? '',
        (stubs) => `${stubs}:/bin`,
      );
      const stubs = shellQuoted(dirname(personCodex));
      await mkdir(join(shellHome, '.config', 'fish'), { recursive: true });
      await writeFile(
        join(shellHome, '.config', 'fish', 'config.fish'),
        `set -gx PATH ${stubs} /bin\n`,
      );

      const result = type(`set -gx PATH ${stubs} $PATH; codex resume`);

      expect(result.status, result.stderr).toBe(0);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      const call = (args: readonly string[]): CodexCall => ({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: terminal.env[CLOUD_SIGN_IN_FILE_ENV] ?? '',
        args: [...settings, ...args],
      });
      expect(await codexCallsIn(record)).toEqual([call(launchCommand.args), call(['resume'])]);
    },
    60_000,
  );

  test.each(REAL_SHELLS)(
    "%s runs the person's codex with the chats' Codex settings and the arguments their own codex alias adds, for a codex resume typed at the prompt",
    async (shell) => {
      const { terminal, type, record, personCodex, shellHome } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
      );
      await appendFile(
        join(shellHome, basename(shell) === 'zsh' ? '.zshrc' : '.bashrc'),
        "alias codex='codex --from-alias'\n",
      );

      const result = type('codex resume');

      expect(result.status, result.stderr).toBe(0);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      expect((await codexCallsIn(record)).at(-1)).toEqual({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: terminal.env[CLOUD_SIGN_IN_FILE_ENV] ?? '',
        args: [...settings, '--from-alias', 'resume'],
      });
    },
    60_000,
  );

  test.each(REAL_SHELLS)(
    "%s keeps running the person's own codex shell function, which reaches their codex with the chats' Codex settings, for a codex resume typed at the prompt",
    async (shell) => {
      const { terminal, type, record, personCodex, shellHome } = await codexTerminal(
        shell,
        (stubs) => `${stubs}:/bin`,
      );
      await appendFile(
        join(shellHome, basename(shell) === 'zsh' ? '.zshrc' : '.bashrc'),
        'codex() { command codex --from-function "$@"; }\n',
      );

      const result = type('codex resume');

      expect(result.status, result.stderr).toBe(0);
      const settings = codexTerminalSessionArgs({
        allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
        mcpServer: PINNED_MCP_SERVER,
      });
      expect((await codexCallsIn(record)).at(-1)).toEqual({
        resolvedAs: personCodex,
        pin: BRAIN_ID,
        loopback: 'codex',
        signInFile: terminal.env[CLOUD_SIGN_IN_FILE_ENV] ?? '',
        args: [...settings, '--from-function', 'resume'],
      });
    },
    60_000,
  );

  test("adds no OpenKnowledge MCP server, for the launch, a codex typed again or codex resume, when the person's Codex already loads OpenKnowledge's user-wide entry, and leaves that config as it was", async () => {
    let codexConfig = '';
    let configBefore = '';
    const { terminal, launchCommand, type, record } = await codexTerminal(
      REAL_SHELLS[0] ?? '/bin/sh',
      (stubs) => `${stubs}:/bin`,
      async (brain) => {
        await mkdir(join(brain.personHome, '.codex'));
        const written = writeEditorMcpConfig(
          EDITOR_TARGETS.codex,
          brain.personHome,
          { mode: 'published', skipAvailabilityCheck: true },
          brain.personHome,
        );
        expect(written.action).toBe('written');
        codexConfig = written.configPath;
        configBefore = await readFile(codexConfig, 'utf8');
      },
    );

    const result = type('codex again\ncodex resume');

    expect(result.status, result.stderr).toBe(0);
    expect(codexConfig).toBe(join(process.env.CODEX_HOME ?? '', 'config.toml'));
    const settings = codexTerminalSessionArgs({
      allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'],
    });
    expect((await codexCallsIn(record)).map((call) => call.args)).toEqual([
      [...settings, ...launchCommand.args],
      [...settings, 'again'],
      [...settings, 'resume'],
    ]);
    expect(await readFile(codexConfig, 'utf8')).toBe(configBefore);
    expect(existsSync(join(terminal.cwd, '.codex'))).toBe(false);
  }, 60_000);

  test.each(REAL_SHELLS)(
    '%s says codex is not found, and does not run itself again, when no other codex is on PATH',
    async (shell) => {
      const { type, record } = await codexTerminal(shell, () => '/bin');

      const result = type('codex resume; echo "codex-status=$?"');

      expect(result.stdout).toContain('codex-status=127');
      expect(result.stderr).toContain('codex: command not found');
      expect(await codexCallsIn(record)).toEqual([]);
    },
    60_000,
  );
});

function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
