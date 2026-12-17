import { existsSync, readFileSync, statSync } from 'node:fs';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import {
  findNodeAtLocation,
  getNodeValue,
  type Node as JsoncNode,
  type ParseError as JsoncParseError,
  parseTree as parseJsoncTree,
} from 'jsonc-parser';
import { parseDocument } from 'yaml';
import { makePiManagedFileEntry } from '../integrations/pi-extension.ts';
import { getTomlConfigEngine } from '../native/toml-config-engine.ts';
import {
  type ConfigFileDeclineReason,
  configFileDeclineReason,
} from '../utils/config-file-error.ts';
import { isObject } from '../utils/is-object.ts';
import type { EditorMcpTarget } from './editors.ts';

const JSONC_PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false };

const JSONC_INVALID_SYMBOL_CODE: number = 1;

function isBenignBomError(error: JsoncParseError, raw: string): boolean {
  return (
    error.error === JSONC_INVALID_SYMBOL_CODE && error.offset === 0 && raw.charCodeAt(0) === 0xfeff
  );
}

export function parseJsoncObjectTree(raw: string): JsoncNode | null {
  const errors: JsoncParseError[] = [];
  const tree = parseJsoncTree(raw, errors, JSONC_PARSE_OPTIONS);
  if (errors.some((error) => !isBenignBomError(error, raw))) return null;
  if (tree?.type !== 'object') return null;
  return tree;
}

function countTopLevelKey(objectNode: JsoncNode, key: string): number {
  let count = 0;
  for (const property of objectNode.children ?? []) {
    const keyNode = property.children?.[0];
    if (keyNode !== undefined && getNodeValue(keyNode) === key) count += 1;
  }
  return count;
}

export function hasDuplicateContainer(
  tree: JsoncNode,
  topLevelKey: string,
  subKey: string | undefined,
): boolean {
  if (countTopLevelKey(tree, topLevelKey) > 1) return true;
  if (subKey === undefined) return false;
  const top = findNodeAtLocation(tree, [topLevelKey]);
  return top?.type === 'object' && countTopLevelKey(top, subKey) > 1;
}

export function serverKeyRepeats(
  tree: JsoncNode,
  topLevelKey: string,
  subKey: string | undefined,
  serverName: string,
): boolean {
  const container = findNodeAtLocation(
    tree,
    serverMapPath(topLevelKey, subKey, serverName).slice(0, -1),
  );
  return container?.type === 'object' && countTopLevelKey(container, serverName) > 1;
}

export const JSON_CONFIG_MAX_BYTES = 10 * 1024 * 1024;

export function serverMapPath(
  topLevelKey: string,
  subKey: string | undefined,
  serverName: string,
): string[] {
  return subKey === undefined ? [topLevelKey, serverName] : [topLevelKey, subKey, serverName];
}

export function readServerContainer(
  root: Record<string, unknown>,
  topLevelKey: string,
  subKey: string | undefined,
): unknown {
  const top = root[topLevelKey];
  if (subKey === undefined) return top;
  return isObject(top) ? top[subKey] : undefined;
}

export type McpConfigDeclineReason =
  | ConfigFileDeclineReason
  | 'unparseable'
  | 'duplicate-container'
  | 'oversize'
  | 'no-native-writer';

export type McpEntryClassification =
  | { kind: 'absent' }
  | { kind: 'no-entry' }
  | { kind: 'present'; entry: Record<string, unknown> }
  | { kind: 'foreign' }
  | { kind: 'decline'; reason: Exclude<McpConfigDeclineReason, 'missing-symlink-target'> };

function classifyContainer(
  config: Record<string, unknown>,
  topLevelKey: string,
  serverName: string,
  subKey?: string,
): McpEntryClassification {
  const servers = readServerContainer(config, topLevelKey, subKey);
  if (!isObject(servers)) return { kind: 'no-entry' };
  const existing = servers[serverName];
  if (isObject(existing)) return { kind: 'present', entry: existing };
  if (serverName === DESKTOP_PRODUCTS.oss.mcpServerName && Object.hasOwn(servers, serverName))
    return { kind: 'foreign' };
  return { kind: 'no-entry' };
}

export function classifyExistingMcpEntry(
  target: EditorMcpTarget,
  cwd: string,
  home?: string,
  configPathOverride?: string,
  serverName: string = target.serverName(cwd),
): McpEntryClassification {
  let configPath: string;
  try {
    configPath = configPathOverride ?? target.configPath(cwd, home);
  } catch {
    return { kind: 'absent' };
  }
  if (!existsSync(configPath)) return { kind: 'absent' };

  try {
    if (statSync(configPath).size > JSON_CONFIG_MAX_BYTES) {
      return { kind: 'decline', reason: 'oversize' };
    }
  } catch (error) {
    return { kind: 'decline', reason: configFileDeclineReason(error) };
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (error) {
    return { kind: 'decline', reason: configFileDeclineReason(error) };
  }
  if (raw.trim() === '') {
    return { kind: 'absent' };
  }

  if (target.format === 'file') {
    return { kind: 'present', entry: makePiManagedFileEntry(raw) };
  }

  if (target.format === 'toml') {
    let config: Record<string, unknown>;
    try {
      config = getTomlConfigEngine().parseToObject(raw);
    } catch {
      return { kind: 'decline', reason: 'unparseable' };
    }
    return classifyContainer(config, target.topLevelKey, serverName, target.serverMapSubKey);
  }

  if (target.format === 'yaml') {
    const doc = parseDocument(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (doc.errors.length > 0) return { kind: 'decline', reason: 'unparseable' };
    const config = (doc.toJS() ?? {}) as Record<string, unknown>;
    return classifyContainer(config, target.topLevelKey, serverName, target.serverMapSubKey);
  }

  const tree = parseJsoncObjectTree(raw);
  if (!tree) return { kind: 'decline', reason: 'unparseable' };
  if (
    hasDuplicateContainer(tree, target.topLevelKey, target.serverMapSubKey) ||
    serverKeyRepeats(tree, target.topLevelKey, target.serverMapSubKey, serverName)
  ) {
    return { kind: 'decline', reason: 'duplicate-container' };
  }
  return classifyContainer(
    getNodeValue(tree) as Record<string, unknown>,
    target.topLevelKey,
    serverName,
    target.serverMapSubKey,
  );
}
