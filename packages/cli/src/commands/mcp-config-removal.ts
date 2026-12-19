import { readFileSync, rmSync } from 'node:fs';
import { classifyMcpLauncherEntry, resolveDesktopProductName } from '@inkeep/openknowledge-core';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { parseDocument } from 'yaml';
import { isOwnPiManagedFileEntry } from '../integrations/pi-extension.ts';
import { getTomlConfigEngine } from '../native/toml-config-engine.ts';
import { configFileDeclineReason } from '../utils/config-file-error.ts';
import {
  type EditorMcpTarget,
  isEntryUpToDate,
  isOwnManagedEntry,
  isReclaimableOwnEntry,
} from './editors.ts';
import { existingFileMode, isCrlfDominant, surgicalJsonDelete } from './jsonc-surgical.ts';
import {
  hasPiExtensionFiles,
  moveRetiredPiExtensionFiles,
  removeRetiredPiExtensionFiles,
  retiredMcpServerNames,
} from './mcp-config-key-move.ts';
import {
  classifyExistingMcpEntry,
  type McpConfigDeclineReason,
  serverMapPath,
} from './mcp-entry-classification.ts';
import { type PiTrustRemoveAction, removePiTrustEntry } from './pi-acp-bridge.ts';
import {
  brainRemovalDecline,
  resolveBrainRemovalFilePath,
  resolveRemovalFilePath,
} from './removal-file-path.ts';

type McpTrustRemoval =
  | {
      trust?: Extract<PiTrustRemoveAction, 'removed' | 'not-present'>;
      trustDetail?: never;
    }
  | {
      trust: Extract<PiTrustRemoveAction, 'kept-shared' | 'kept-unowned'>;
      trustDetail: string;
    };

export type McpRemoveOutcome =
  | ({ kind: 'removed' } & McpTrustRemoval)
  | { kind: 'not-present' }
  | { kind: 'left-foreign' }
  | { kind: 'declined'; reason: McpConfigDeclineReason };

function isRemovableOwnEntry(entry: unknown): boolean {
  if (resolveDesktopProductName() === 'oss') return isReclaimableOwnEntry(entry);
  return (
    isEntryUpToDate(entry) ||
    isOwnManagedEntry(entry) ||
    isOwnPiManagedFileEntry(entry) ||
    classifyMcpLauncherEntry(entry).kind === 'recognized'
  );
}

const JSON_CONFIG_MAX_BYTES = 10 * 1024 * 1024;

function cleanupPiTrust(
  cwd: string,
  home: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  recordedOnly = false,
): McpTrustRemoval {
  const trust = removePiTrustEntry(cwd, home, env, { recordedOnly });
  switch (trust.action) {
    case 'removed':
    case 'not-present':
      return { trust: trust.action };
    case 'kept-shared':
    case 'kept-unowned':
      return { trust: trust.action, trustDetail: trust.detail };
    case 'failed':
    case 'refused-unreadable':
    case 'kept-unverified': {
      const retained = recordedOnly
        ? 'Trust cleanup remains incomplete'
        : 'The bridge file was left untouched';
      throw new Error(
        `Pi trust cleanup failed (${trust.action}):\n${trust.error}\n${retained} so cleanup can be retried.`,
      );
    }
    default: {
      const exhaustive: never = trust;
      throw new Error(`unhandled Pi trust cleanup result: ${exhaustive}`);
    }
  }
}

function cleanupAbsentPiBridge(
  target: EditorMcpTarget,
  cwd: string,
  home: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): McpRemoveOutcome {
  if (target.id !== 'pi' || target.format !== 'file') return { kind: 'not-present' };
  const trust = cleanupPiTrust(cwd, home, env, true);
  return trust.trust === 'not-present' ? { kind: 'not-present' } : { kind: 'removed', ...trust };
}

type EntryEditorTarget = Extract<EditorMcpTarget, { format: 'json' | 'toml' | 'yaml' }>;

type McpEntryRemovalPlan =
  | { kind: 'removed'; path: string; raw: string; text: string }
  | { kind: 'not-present' }
  | { kind: 'left-foreign' }
  | { kind: 'declined'; reason: McpConfigDeclineReason };

type EntryEdit =
  | { kind: 'edited'; raw: string; text: string }
  | { kind: 'not-present' }
  | { kind: 'declined'; reason: McpConfigDeclineReason };

export function planOwnMcpEntryRemoval(
  target: EntryEditorTarget,
  cwd: string,
  home?: string,
  configPathOverride?: string,
  isOwn: (entry: unknown) => boolean = isRemovableOwnEntry,
): McpEntryRemovalPlan {
  let configPath: string;
  try {
    configPath = configPathOverride ?? target.configPath(cwd, home);
  } catch {
    return { kind: 'not-present' };
  }
  const resolved =
    configPathOverride === undefined
      ? resolveRemovalFilePath(configPath)
      : resolveBrainRemovalFilePath(configPath, cwd);
  if (resolved.kind !== 'ready') return resolved;

  let raw: string | undefined;
  let text: string | undefined;
  let foreign = false;
  for (const serverName of [target.serverName(cwd), ...retiredMcpServerNames()]) {
    const classified = classifyExistingMcpEntry(target, cwd, home, resolved.path, serverName);
    if (classified.kind === 'absent' || classified.kind === 'no-entry') continue;
    if (classified.kind === 'decline') return { kind: 'declined', reason: classified.reason };
    if (classified.kind === 'foreign' || !isOwn(classified.entry)) {
      foreign = true;
      continue;
    }
    if (raw === undefined) {
      try {
        raw = readFileSync(resolved.path, 'utf-8');
      } catch (error) {
        return { kind: 'declined', reason: configFileDeclineReason(error) };
      }
    }
    const edit = withoutEntry(target, text ?? raw, serverName);
    if (edit.kind === 'declined') return edit;
    if (edit.kind === 'edited') text = edit.text;
  }
  if (raw !== undefined && text !== undefined && text !== raw) {
    return { kind: 'removed', path: resolved.path, raw, text };
  }
  return foreign ? { kind: 'left-foreign' } : { kind: 'not-present' };
}

function withoutEntry(target: EntryEditorTarget, raw: string, serverName: string): EntryEdit {
  if (Buffer.byteLength(raw, 'utf-8') > JSON_CONFIG_MAX_BYTES) {
    return { kind: 'declined', reason: 'oversize' };
  }
  if (target.format === 'toml') return tomlWithoutEntry(raw, serverName);
  if (target.format === 'yaml') return yamlWithoutEntry(raw, target.topLevelKey, serverName);
  return jsonWithoutEntry(raw, target.topLevelKey, target.serverMapSubKey, serverName);
}

export function removeOwnMcpEntry(
  target: EditorMcpTarget,
  cwd: string,
  home?: string,
  configPathOverride?: string,
  env?: NodeJS.ProcessEnv,
): McpRemoveOutcome {
  if (target.format !== 'file') {
    const planned = planOwnMcpEntryRemoval(target, cwd, home, configPathOverride);
    if (planned.kind !== 'removed') return planned;
    if (planned.text !== planned.raw) {
      atomicWriteFileSync(planned.path, planned.text, { mode: existingFileMode(planned.path) });
    }
    return { kind: 'removed' };
  }

  let configPath: string;
  try {
    configPath = configPathOverride ?? target.configPath(cwd, home);
  } catch {
    return { kind: 'not-present' };
  }
  if (configPathOverride !== undefined && hasPiExtensionFiles(configPath)) {
    const declined = brainRemovalDecline(configPath, cwd);
    if (declined) return declined;
  }
  moveRetiredPiExtensionFiles(configPath);
  removeRetiredPiExtensionFiles(configPath);
  const resolved = resolveRemovalFilePath(configPath);
  if (resolved.kind === 'not-present') return cleanupAbsentPiBridge(target, cwd, home, env);
  if (resolved.kind === 'declined') return resolved;

  const classified = classifyExistingMcpEntry(target, cwd, home, resolved.path);
  if (classified.kind === 'absent' || classified.kind === 'no-entry') {
    return cleanupAbsentPiBridge(target, cwd, home, env);
  }
  if (classified.kind === 'decline') {
    return { kind: 'declined', reason: classified.reason };
  }
  if (classified.kind === 'foreign' || !isRemovableOwnEntry(classified.entry)) {
    return { kind: 'left-foreign' };
  }

  const trust = cleanupPiTrust(cwd, home, env);
  try {
    rmSync(configPath, { force: true });
  } catch (error) {
    if (!trust.trustDetail) throw error;
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${trust.trustDetail}`,
      {
        cause: error,
      },
    );
  }
  return {
    kind: 'removed',
    ...trust,
  };
}

function jsonWithoutEntry(
  raw: string,
  topLevelKey: string,
  subKey: string | undefined,
  serverName: string,
): EntryEdit {
  const { text, changed } = surgicalJsonDelete(raw, serverMapPath(topLevelKey, subKey, serverName));
  if (!changed) {
    return { kind: 'not-present' };
  }
  return { kind: 'edited', raw, text };
}

function yamlWithoutEntry(raw: string, topLevelKey: string, serverName: string): EntryEdit {
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const body = hasBom ? raw.slice(1) : raw;
  const doc = parseDocument(body);
  if (doc.errors.length > 0) {
    return { kind: 'declined', reason: 'unparseable' };
  }

  const path = [topLevelKey, serverName];
  if (!doc.hasIn(path)) {
    return { kind: 'not-present' };
  }
  doc.deleteIn(path);

  let text = doc.toString();
  const crlfDominant = isCrlfDominant(body);
  const wantTrailingNewline = body.trim() === '' || body.endsWith('\n');
  if (wantTrailingNewline) {
    if (!text.endsWith('\n')) text = `${text}\n`;
  } else {
    text = text.replace(/\n+$/, '');
  }
  if (crlfDominant) {
    text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  }
  return { kind: 'edited', raw, text: `${hasBom ? '\uFEFF' : ''}${text}` };
}

function tomlWithoutEntry(raw: string, serverName: string): EntryEdit {
  const engine = getTomlConfigEngine();
  if (engine.backend === 'fallback') {
    return { kind: 'declined', reason: 'no-native-writer' };
  }

  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const body = hasBom ? raw.slice(1) : raw;
  const crlfDominant = isCrlfDominant(body);
  const wantTrailingNewline = body.trim() === '' || body.endsWith('\n');

  let result: { text: string; existed: boolean };
  try {
    result = engine.removeEntry(body, serverName);
  } catch {
    return { kind: 'declined', reason: 'unparseable' };
  }
  if (!result.existed) {
    return { kind: 'not-present' };
  }

  let text = result.text;
  if (wantTrailingNewline) {
    if (!text.endsWith('\n')) text = `${text}\n`;
  } else {
    text = text.replace(/\n+$/, '');
  }
  if (crlfDominant) {
    text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  }
  return { kind: 'edited', raw, text: `${hasBom ? '\uFEFF' : ''}${text}` };
}
