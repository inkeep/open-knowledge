import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { OPEN_KNOWLEDGE_DOCS_URL, RETIRED_CONFIG_DIR } from '@inkeep/openknowledge-core';
import {
  importProgressPath,
  localBrainsFolder,
  OPENKNOWLEDGE_DIR,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/brain-discovery';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { cloudFederatedMcpPointerPath } from '@inkeep/openknowledge-core/server';
import { boundedErrnoCode, errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import { readCliCloudPointer } from '../../commands/pointer.ts';
import { PRE_RENAME_NPM_PACKAGE } from '../../npm-package.ts';

const MIGRATION_GUIDE_URL = `${OPEN_KNOWLEDGE_DOCS_URL}/migrate/v0-to-v1`;
const V0_MCP_FALLBACK_COMMAND = `npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`;

const EARLIER_VERSION_HOME_FOLDERS = [
  RETIRED_CONFIG_DIR,
  `${RETIRED_CONFIG_DIR}-beta`,
  `${RETIRED_CONFIG_DIR}-cloud`,
] as const;

function missing(error: unknown): boolean {
  const code = errnoCodeOrUnknown(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  process.stderr.write(`[mcp] Could not check for earlier OpenKnowledge state (${code}).\n`);
  return false;
}

export type EarlierVersionSignal = 'disk' | 'retired-channel';

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    missing(error);
    return resolve(path);
  }
}

export function detectEarlierVersionSignal({
  home,
  startupCwd,
  env,
}: {
  readonly startupCwd?: string;
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): EarlierVersionSignal | undefined {
  if (home !== undefined) {
    for (const folder of EARLIER_VERSION_HOME_FOLDERS) {
      try {
        if (readdirSync(join(home, folder)).length > 0) return 'disk';
      } catch (error) {
        if (!missing(error)) return undefined;
      }
    }
  }
  if (startupCwd !== undefined && isAbsolute(startupCwd)) {
    const homes = new Set([canonical(homedir())]);
    if (home !== undefined) homes.add(canonical(home));
    for (let root = canonical(startupCwd); ; root = dirname(root)) {
      if (!homes.has(root)) {
        try {
          if (statSync(join(root, RETIRED_CONFIG_DIR)).isDirectory()) return 'disk';
        } catch (error) {
          if (!missing(error)) return undefined;
        }
      }
      if (dirname(root) === root) break;
    }
  }
  return (env?.OK_CHANNEL ?? '').trim() !== '' ? 'retired-channel' : undefined;
}

export function homeDirForStateRoot(stateRoot: string): string | undefined {
  const name = basename(stateRoot);
  return Object.values(DESKTOP_PRODUCTS).some((product) => product.userHomeDirName === name)
    ? dirname(stateRoot)
    : undefined;
}

export function hasCloudSignInPointer(home: string): boolean {
  if (readFederatedMcpPointer(home) !== undefined) return true;
  try {
    if (readCliCloudPointer(home) !== undefined) return true;
  } catch (error) {
    const code = boundedErrnoCode(error);
    if (code !== 'ENOTDIR') {
      const errorClass = code ?? (error instanceof Error ? error.name : 'unknown');
      process.stderr.write(`[mcp] Could not read the CLI Cloud sign-in (${errorClass}).\n`);
      return true;
    }
  }
  try {
    readFileSync(cloudFederatedMcpPointerPath(home));
  } catch (error) {
    if (!missing(error)) return true;
  }
  return false;
}

export function hasLocalBrainRecords(stateRoot: string): boolean {
  try {
    const store = localBrainsFolder(stateRoot);
    for (const entry of readdirSync(store, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      const directory = join(store, entry.name);
      for (const file of [
        join(directory, 'project.sqlite'),
        join(directory, 'project.json'),
        importProgressPath(directory),
        importProgressPath(join(directory, OPENKNOWLEDGE_DIR)),
      ]) {
        try {
          if (statSync(file).isFile()) return true;
        } catch (error) {
          if (!missing(error)) return true;
        }
      }
    }
    return false;
  } catch (error) {
    return !missing(error);
  }
}

export function earlierVersionMigrationNotice(signal: EarlierVersionSignal): string {
  const evidence =
    signal === 'disk'
      ? 'but earlier OpenKnowledge v0 state was found on this computer. Existing v0 notes'
      : 'and this MCP launch carries the retired `OK_CHANNEL` variable from an earlier OpenKnowledge v0 setup. Existing v0 notes (if any are on this computer)';
  return `No OpenKnowledge 1.0 brains are configured yet, ${evidence} stay untouched in their original content folders on disk; OpenKnowledge 1.0 does not import v0 folders automatically. Two ways forward: (1) follow the upgrade guide at ${MIGRATION_GUIDE_URL} (inspect \`.ok/config.yml\` for \`content.dir\` and the root and nested \`.okignore\` files for exclusions, back up, and confirm with the user) before opening the verified content folder in OpenKnowledge 1.0 (in the app, or with \`brains\` \`create_local\` when the user asks); or (2) stay on v0 by asking the user to point their AI tool's MCP server configuration at \`${V0_MCP_FALLBACK_COMMAND}\` and start a new session.`;
}
