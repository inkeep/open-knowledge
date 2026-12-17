import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { BundleStateFile } from '@inkeep/openknowledge';
import {
  ACP_LAUNCH_FAILURE_LOG,
  DESKTOP_PRODUCTS,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import { windowsSegmentHazard } from '@inkeep/openknowledge-core/asset-naming';
import { selectedCloudServer } from '@inkeep/openknowledge-core/brain-discovery';
import { nativeMcpResource } from '@inkeep/openknowledge-core/cloud-auth';
import { homeKey, type PlaceRef } from '@inkeep/openknowledge-core/names';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  openKnowledgeAgentsDir,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { ensureAgentCliBinDir } from '../../shared/agent-cli-bin-dir.ts';
import {
  type AgentBrain,
  cloudAgentBrainKey,
  folderAgentBrainKey,
  TERMINAL_SESSIONS_FOLDER_NAME,
} from '../../shared/agent-host.ts';
import type { BrainPin } from '../../shared/brain-pin.ts';
import type { DesktopLogger } from '../desktop-logger.ts';

export type AgentBrainIdentity =
  | { readonly kind: 'cloud'; readonly workspaceId: string; readonly projectId: string }
  | { readonly kind: 'folder'; readonly projectId: string }
  | { readonly kind: 'home'; readonly place: PlaceRef };

export interface AgentWindowBrain {
  readonly identity: AgentBrainIdentity;
  readonly name: string;
  readonly folder: string | null;
  readonly cloudOrigin: string | undefined;
}

const THIS_DEVICE_FOLDER = 'this_device';
const HOME_FOLDER = 'home';

function idFolder(kind: 'workspace' | 'brain', id: string): string {
  const reservedFolder = kind === 'workspace' ? THIS_DEVICE_FOLDER : HOME_FOLDER;
  if (
    !isSafePathSegment(id) ||
    id.toLowerCase() === reservedFolder ||
    (process.platform === 'win32' && windowsSegmentHazard(id) !== null)
  )
    throw new Error(`A ${kind} ID cannot name a folder: ${JSON.stringify(id)}`);
  return id;
}

type StateFolders = readonly [string, string];
const STATE_FOLDER_DEPTH: StateFolders['length'] = 2;

export function agentStateRoot(home: string): string {
  return join(openKnowledgeUserHomeDir(home), 'agent-sessions', 'workspaces');
}

export function isInTerminalSessionsFolder(folder: string, home: string): boolean {
  const inside = relative(agentStateRoot(home), folder);
  if (isAbsolute(inside)) return false;
  const segments = inside.split(sep);
  return segments[0] !== '..' && segments[STATE_FOLDER_DEPTH] === TERMINAL_SESSIONS_FOLDER_NAME;
}

export async function terminalCommandFolders(
  platform: NodeJS.Platform,
  home: string,
  cli: Pick<AgentBrain['cli'], 'command' | 'commandName'>,
): Promise<readonly string[]> {
  if (platform === 'win32') return [];
  const agentsDir = openKnowledgeAgentsDir(openKnowledgeUserHomeDir(home));
  return [await ensureAgentCliBinDir(agentsDir, cli.command, cli.commandName)];
}

function stateFolders(brain: AgentBrainIdentity): StateFolders {
  switch (brain.kind) {
    case 'cloud':
      return [idFolder('workspace', brain.workspaceId), idFolder('brain', brain.projectId)];
    case 'folder':
      return [THIS_DEVICE_FOLDER, idFolder('brain', brain.projectId)];
    case 'home':
      return [
        brain.place.host === 'cloud'
          ? idFolder('workspace', brain.place.workspaceId)
          : THIS_DEVICE_FOLDER,
        HOME_FOLDER,
      ];
  }
}

function brainAddress(brain: AgentBrainIdentity): {
  readonly key: string;
  readonly pin: readonly string[];
  readonly envPin: BrainPin;
} {
  switch (brain.kind) {
    case 'cloud':
      return {
        key: cloudAgentBrainKey(brain.projectId),
        pin: ['--brain-id', brain.projectId],
        envPin: { OK_BRAIN_ID: brain.projectId },
      };
    case 'folder':
      return {
        key: folderAgentBrainKey(brain.projectId),
        pin: ['--brain-id', brain.projectId],
        envPin: { OK_BRAIN_ID: brain.projectId },
      };
    case 'home':
      return { key: homeKey(brain.place), pin: [], envPin: {} };
  }
}

export function agentBrainFor(input: {
  readonly home: string;
  readonly cliPath: string;
  readonly cliCommand: string;
  readonly cliCommandName: string;
  readonly name: string;
  readonly project: AgentBrainIdentity;
  readonly syncedFolder: string | null;
}): AgentBrain {
  const { key, pin, envPin } = brainAddress(input.project);
  const stateDir = join(agentStateRoot(input.home), ...stateFolders(input.project));
  const command = input.cliCommandName;
  const oss = command === DESKTOP_PRODUCTS.oss.cliCommandName;
  const noteFor = (folder: string) =>
    `The user's brain is "${input.name}", stored in OpenKnowledge. ${folder} ` +
    'When the user asks about their files, documents, or brain, they mean this ' +
    `brain: read and change it with the \`${command}\` command, which is already ` +
    'pinned to it, so leave out `--brain`; ' +
    `"${input.name}" is a display name, not a value for \`--brain\`.`;
  const home = input.project.kind === 'home';
  const place = input.project.kind === 'home' ? input.project.place : null;
  const workspaceNote =
    place?.host === 'cloud'
      ? ` The user is in the Cloud workspace with ID "${place.workspaceId}": create Cloud brains there unless the user names another workspace.`
      : '';
  const scratchRule =
    'Your working folder is a temporary scratch folder that is deleted when this chat ends, so keep ' +
    "nothing there that the user wants to keep, and put a new brain's folder outside it.";
  const homeNote =
    `No OpenKnowledge brain is open. ${scratchRule} ` +
    `List the user's brains with \`${command} brains\`, and create one with \`${command} brains create_local\` ` +
    `(a folder on this computer) or \`${command} brains create\` (Cloud) when the user asks for a brain ` +
    'or when a migration should become one. To work in a brain, pass `--brain` its name or `scope/name` ' +
    `as \`${command} brains\` lists it.` +
    workspaceNote;
  const scratchNote = home
    ? homeNote
    : noteFor('Your working folder is a scratch workbench, not the brain.');
  const mcpFolder =
    'Your working folder is a synced copy of the brain. It can lag behind, and edits made there are not ' +
    'attributed to you, so do not read, search or edit its files directly. Use the brain skills in your own skills folder there.';
  const mcpScratch = 'Your working folder is a scratch workbench, not the brain.';
  const mcpNoteFor = (folder: string, selection: 'pinned' | 'unpinned') =>
    `The user's brain is "${input.name}", stored in OpenKnowledge. ${folder} ` +
    'Use the connected OpenKnowledge brain MCP tools to read and change this brain. ' +
    (selection === 'pinned'
      ? 'The MCP is already pinned to this brain. '
      : "List brains with the brains tool and pass this brain's qualified name as brain. ") +
    'Use its skills tool to discover brain skills and its exec tool to read their files.';
  const mcpScratchNote = home
    ? `No OpenKnowledge brain is open. ${scratchRule} ` +
      'Use the OpenKnowledge MCP brains tool to list or create a brain when the user asks for one.' +
      workspaceNote
    : mcpNoteFor(mcpScratch, 'pinned');
  return {
    key,
    workDir: input.syncedFolder ?? stateDir,
    stateDir,
    scratchWorkbench: input.syncedFolder === null,
    note: oss
      ? input.syncedFolder === null
        ? mcpScratchNote
        : mcpNoteFor('This folder is a synced copy. Use the MCP tools for brain files.', 'pinned')
      : input.syncedFolder === null
        ? scratchNote
        : noteFor(
            'Your working folder is a synced copy of the brain. It can lag behind, and edits made there ' +
              'are not attributed to you, so do not read, search or edit its files directly. Use the brain ' +
              "skills in your own skills folder there like any other skill you have; for this brain's skills kept in " +
              `other agents' skills folders, list them with \`${command} skills list\`, passing each page's ` +
              `\`nextCursor\` back as \`--op.cursor\` until it is \`null\`, and read one ` +
              `with \`${command} exec 'cat <path>'\`.`,
          ),
    scratchNote: oss ? mcpScratchNote : scratchNote,
    mcpNote: input.syncedFolder === null ? mcpScratchNote : mcpNoteFor(mcpFolder, 'pinned'),
    mcpScratchNote,
    ...(oss &&
      !home && {
        unpinnedMcp: {
          note: mcpNoteFor(input.syncedFolder === null ? mcpScratch : mcpFolder, 'unpinned'),
          scratchNote: mcpNoteFor(mcpScratch, 'unpinned'),
        },
      }),
    divergenceNote: home
      ? `No OpenKnowledge brain is open. ${scratchRule} ` +
        'The local OpenKnowledge tool contract is too old for Cloud brains. ' +
        'Use the OpenKnowledge Cloud MCP for Cloud brains and the local OpenKnowledge MCP for local brains.'
      : `The user's current brain is "${input.name}". The local OpenKnowledge tool contract is too old for Cloud brains. ` +
        'Use the OpenKnowledge Cloud MCP for Cloud brains and the local OpenKnowledge MCP for local brains. ' +
        'List brains through the appropriate MCP and select this brain by its name. ' +
        `The bundled \`${command}\` command is outdated for Cloud brains in this session.`,
    cli: { command: input.cliCommand, commandName: command, pin: envPin },
    mcp:
      oss && input.cliPath.endsWith('.mjs')
        ? {
            command: process.execPath,
            args: [input.cliPath, 'mcp', ...pin],
            env: { ELECTRON_RUN_AS_NODE: '1', [OK_CHANNEL_ENV]: 'oss' },
          }
        : { command: input.cliPath, args: ['mcp', ...pin] },
    ...(home && input.name !== '' ? { homeName: input.name } : {}),
    ...(input.name !== '' ? { displayName: input.name } : {}),
  };
}

export function agentCloudMcpResource(
  cloudOrigin: string | undefined,
  savedPointer: () => { readonly resource: string } | undefined,
): string | undefined {
  return cloudOrigin === undefined ? savedPointer()?.resource : nativeMcpResource(cloudOrigin);
}

export function agentCloudResources(
  cloudOrigin: string | undefined,
  savedPointer: () => { readonly resource: string } | undefined,
  signInOrigin: string | undefined,
): Pick<AgentBrain, 'cloudMcpResource' | 'cloudSignInResource'> {
  const selected = selectedCloudServer();
  if (selected === null) return {};
  const cloudMcpResource = agentCloudMcpResource(cloudOrigin, savedPointer);
  if (
    cloudMcpResource !== undefined &&
    (selected === undefined || URL.parse(cloudMcpResource)?.origin === selected)
  )
    return { cloudMcpResource };
  if (selected !== undefined && signInOrigin !== selected) return {};
  return signInOrigin === undefined ? {} : { cloudSignInResource: nativeMcpResource(signInOrigin) };
}

export const AGENT_LAUNCH_FAILURE_STATE_FILE = `agent-${ACP_LAUNCH_FAILURE_LOG}`;

export async function agentLaunchFailureStateFile(
  stateDir: () => Promise<string | null>,
  logger: Pick<DesktopLogger, 'warn'>,
): Promise<BundleStateFile | null> {
  try {
    const dir = await stateDir();
    if (dir === null) return null;
    return {
      name: AGENT_LAUNCH_FAILURE_STATE_FILE,
      content: await readFile(join(dir, ACP_LAUNCH_FAILURE_LOG), 'utf8'),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    logger.warn(
      {
        err,
        event: 'bug-report.agent-launch-failures',
        file: AGENT_LAUNCH_FAILURE_STATE_FILE,
        attached: false,
      },
      'bug-report: agent launch-failure log could not be read; the report goes without it',
    );
    return null;
  }
}
