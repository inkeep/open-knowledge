import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import {
  CHECKOUT_CLI_COMMAND,
  DESKTOP_PRODUCTS,
  isDevChannel,
  type McpLauncherDeclineReason,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import { atomicWriteFileSync, withFileLockSync } from '@inkeep/openknowledge-core/server';
import { applyEdits as applyJsoncEdits, getNodeValue, modify as modifyJsonc } from 'jsonc-parser';
import { stringify as stringifyToml } from 'smol-toml';
import { isCollection, parseDocument, stringify as stringifyYaml } from 'yaml';
import { buildPiExtensionSource } from '../integrations/pi-extension.ts';
import { assertBrainPathSafe } from '../integrations/write-brain-skill.ts';
import { debugNativeLoadFailure } from '../native/load-native-config.ts';
import { resolveHarnessWritePaths } from '../native/symlink-resolve.ts';
import {
  getTomlConfigEngine,
  type TomlConfigEngine,
  type TomlUpsertResult,
} from '../native/toml-config-engine.ts';
import { configFileDeclineReason } from '../utils/config-file-error.ts';
import { isObject } from '../utils/is-object.ts';
import {
  ALL_EDITOR_IDS,
  droppedManagedKeys,
  EDITOR_TARGETS,
  type EditorId,
  type EditorMcpTarget,
  entryCarriesOwnChain,
  isOwnManagedEntry,
  isReclaimableOwnEntry,
  type McpInstallOptions,
  managedEntryKeys,
  managedEntryValue,
  resolveEditorTargets,
  userMcpTarget,
} from './editors.ts';
import { detectJsonIndent, existingFileMode, isCrlfDominant } from './jsonc-surgical.ts';
import { moveRetiredKeysAtPath, moveRetiredPiExtensionFiles } from './mcp-config-key-move.ts';
import {
  classifyExistingMcpEntry,
  hasDuplicateContainer,
  JSON_CONFIG_MAX_BYTES,
  type McpConfigDeclineReason,
  parseJsoncObjectTree,
  readServerContainer,
  serverMapPath,
} from './mcp-entry-classification.ts';

function writeJsonConfig(path: string, config: Record<string, unknown>): void {
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

function writeTomlConfig(path: string, config: Record<string, unknown>): void {
  const serialized = stringifyToml(config);
  atomicWriteFileSync(path, serialized.endsWith('\n') ? serialized : `${serialized}\n`);
}

function writeYamlConfig(path: string, config: Record<string, unknown>): void {
  const serialized = stringifyYaml(config);
  atomicWriteFileSync(path, serialized.endsWith('\n') ? serialized : `${serialized}\n`);
}

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => jsonValueEqual(value, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => Object.hasOwn(b, key) && jsonValueEqual(a[key], b[key]));
  }
  return false;
}

function managedEntryFieldsEqual(
  existing: unknown,
  desired: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return isObject(existing) && keys.every((key) => jsonValueEqual(existing[key], desired[key]));
}

type JsonUpsertOutcome =
  | { kind: 'written' | 'overwritten' | 'unchanged' }
  | { kind: 'declined'; reason: McpWriteDeclineReason };

function freshServerMapObject(
  topLevelKey: string,
  subKey: string | undefined,
  serverName: string,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const inner = { [serverName]: entry };
  return { [topLevelKey]: subKey === undefined ? inner : { [subKey]: inner } };
}

function upsertJsonMcpConfig(
  configPath: string,
  topLevelKey: string,
  serverName: string,
  entry: Record<string, unknown>,
  subKey?: string,
  replaceEntry = false,
  pruneOnly = false,
): JsonUpsertOutcome {
  if (!existsSync(configPath)) {
    if (pruneOnly) return { kind: 'unchanged' };
    writeJsonConfig(configPath, freshServerMapObject(topLevelKey, subKey, serverName, entry));
    return { kind: 'written' };
  }
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (err) {
    debugNativeLoadFailure('json config read failed', err);
    return { kind: 'declined', reason: configFileDeclineReason(err) };
  }
  if (raw.trim() === '') {
    if (pruneOnly) return { kind: 'unchanged' };
    writeJsonConfig(configPath, freshServerMapObject(topLevelKey, subKey, serverName, entry));
    return { kind: 'written' };
  }
  if (Buffer.byteLength(raw, 'utf-8') > JSON_CONFIG_MAX_BYTES) {
    return { kind: 'declined', reason: 'oversize' };
  }
  const tree = parseJsoncObjectTree(raw);
  if (!tree) return { kind: 'declined', reason: 'unparseable' };
  if (hasDuplicateContainer(tree, topLevelKey, subKey)) {
    return { kind: 'declined', reason: 'duplicate-container' };
  }

  const root = getNodeValue(tree) as Record<string, unknown>;
  const container = readServerContainer(root, topLevelKey, subKey);
  const existing = isObject(container) ? container[serverName] : undefined;
  const entryExists = existing !== undefined;
  const managedKeys = managedEntryKeys(entry);
  const exactMatch =
    entryExists && replaceEntry
      ? isOwnManagedEntry(existing)
      : entryExists && managedEntryFieldsEqual(existing, entry, managedKeys);
  if (exactMatch) {
    return { kind: pruneOnly ? 'unchanged' : 'overwritten' };
  }

  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const body = hasBom ? raw.slice(1) : raw;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const formattingOptions = { ...detectJsonIndent(body), eol };
  const entryPath = serverMapPath(topLevelKey, subKey, serverName);
  let editedBody = body;
  if (pruneOnly) {
    const current = isObject(existing) ? existing : undefined;
    for (const key of droppedManagedKeys(current, entry)) {
      const edits = modifyJsonc(
        editedBody,
        [...entryPath, key],
        managedEntryValue(key, current, entry),
        { formattingOptions },
      );
      editedBody = applyJsoncEdits(editedBody, edits);
    }
  } else if (entryExists && !replaceEntry && entryCarriesOwnChain(existing)) {
    const current = isObject(existing) ? existing : undefined;
    for (const key of managedKeys) {
      const edits = modifyJsonc(
        editedBody,
        [...entryPath, key],
        managedEntryValue(key, current, entry),
        { formattingOptions },
      );
      editedBody = applyJsoncEdits(editedBody, edits);
    }
  } else {
    const edits = modifyJsonc(editedBody, entryPath, entry, { formattingOptions });
    editedBody = applyJsoncEdits(editedBody, edits);
  }
  const newText = `${hasBom ? '\uFEFF' : ''}${editedBody}`;
  if (newText !== raw) {
    atomicWriteFileSync(configPath, newText, { mode: existingFileMode(configPath) });
  }
  if (pruneOnly && newText === raw) return { kind: 'unchanged' };
  return { kind: entryExists ? 'overwritten' : 'written' };
}

type TomlUpsertOutcome =
  | { kind: 'written' | 'overwritten' | 'unchanged' }
  | { kind: 'declined'; reason: McpWriteDeclineReason };

function upsertTomlMcpConfig(
  engine: TomlConfigEngine,
  configPath: string,
  topLevelKey: string,
  serverName: string,
  entry: Record<string, unknown>,
  replaceEntry = false,
  pruneOnly = false,
): TomlUpsertOutcome {
  let raw = '';
  if (existsSync(configPath)) {
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (err) {
      debugNativeLoadFailure('toml config read failed', err);
      return { kind: 'declined', reason: configFileDeclineReason(err) };
    }
  }
  const blank = raw.trim() === '';
  if (blank && pruneOnly) return { kind: 'unchanged' };

  if (engine.backend === 'fallback') {
    if (!blank) return { kind: 'declined', reason: 'no-native-writer' };
    writeTomlConfig(configPath, { [topLevelKey]: { [serverName]: entry } });
    return { kind: 'written' };
  }

  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const body = hasBom ? raw.slice(1) : raw;
  const crlfDominant = isCrlfDominant(body);
  const wantTrailingNewline = blank || body.endsWith('\n');

  let result: TomlUpsertResult;
  let replacing = false;
  try {
    const existing = existingTomlEntry(engine, body, topLevelKey, serverName);
    if (pruneOnly) {
      let pruned = body;
      for (const key of existing === undefined ? [] : droppedManagedKeys(existing, entry)) {
        const next = managedEntryValue(key, existing, entry);
        pruned =
          next === undefined
            ? engine.removeEntryKey(pruned, serverName, key).text
            : engine.upsertEntry(pruned, serverName, { [key]: next }).text;
      }
      result = { text: pruned, existed: existing !== undefined };
    } else {
      const plan = tomlWritePlan(existing, entry, replaceEntry);
      replacing = plan.kind === 'replace';
      let base = replacing ? engine.removeEntry(body, serverName).text : body;
      if (plan.kind === 'merge') {
        for (const key of plan.prune) {
          const next = managedEntryValue(key, existing, entry);
          base =
            next === undefined
              ? engine.removeEntryKey(base, serverName, key).text
              : engine.upsertEntry(base, serverName, { [key]: next }).text;
        }
      }
      result = engine.upsertEntry(base, serverName, entry);
    }
  } catch (err) {
    debugNativeLoadFailure('upsertEntry failed', err);
    return { kind: 'declined', reason: 'unparseable' };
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
  const newText = `${hasBom ? '\uFEFF' : ''}${text}`;

  if (newText !== raw) {
    atomicWriteFileSync(configPath, newText, { mode: existingFileMode(configPath) });
  }
  if (pruneOnly && newText === raw) return { kind: 'unchanged' };
  return { kind: result.existed || replacing ? 'overwritten' : 'written' };
}

function existingTomlEntry(
  engine: TomlConfigEngine,
  body: string,
  topLevelKey: string,
  serverName: string,
): Record<string, unknown> | undefined {
  if (body.trim() === '') return undefined;
  const container = engine.parseToObject(body)[topLevelKey];
  const existing = isObject(container) ? container[serverName] : undefined;
  return isObject(existing) ? existing : undefined;
}

type TomlWritePlan = { kind: 'merge'; prune: readonly string[] } | { kind: 'replace' };

function tomlWritePlan(
  existing: Record<string, unknown> | undefined,
  entry: Record<string, unknown>,
  replaceEntry: boolean,
): TomlWritePlan {
  if (existing === undefined || isReclaimableOwnEntry(existing))
    return { kind: 'merge', prune: [] };
  if (replaceEntry || !entryCarriesOwnChain(existing)) return { kind: 'replace' };
  return { kind: 'merge', prune: droppedManagedKeys(existing, entry) };
}

type YamlUpsertOutcome =
  | { kind: 'written' | 'overwritten' | 'unchanged' }
  | { kind: 'declined'; reason: McpWriteDeclineReason };

function upsertYamlMcpConfig(
  configPath: string,
  topLevelKey: string,
  serverName: string,
  entry: Record<string, unknown>,
  replaceEntry = false,
  pruneOnly = false,
): YamlUpsertOutcome {
  let raw = '';
  if (existsSync(configPath)) {
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (err) {
      debugNativeLoadFailure('yaml config read failed', err);
      return { kind: 'declined', reason: configFileDeclineReason(err) };
    }
  }
  if (raw.trim() === '') {
    if (pruneOnly) return { kind: 'unchanged' };
    writeYamlConfig(configPath, { [topLevelKey]: { [serverName]: entry } });
    return { kind: 'written' };
  }
  if (Buffer.byteLength(raw, 'utf-8') > JSON_CONFIG_MAX_BYTES) {
    return { kind: 'declined', reason: 'oversize' };
  }

  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const body = hasBom ? raw.slice(1) : raw;
  const doc = parseDocument(body);
  if (doc.errors.length > 0) return { kind: 'declined', reason: 'unparseable' };

  const path = [topLevelKey, serverName];
  const entryExists = doc.hasIn(path);
  if (doc.hasIn([topLevelKey]) && !isCollection(doc.getIn([topLevelKey], true))) {
    doc.deleteIn([topLevelKey]);
  }
  const existingEntryNode = doc.getIn(path, true);
  const mergeInPlace =
    entryExists &&
    isCollection(existingEntryNode) &&
    (replaceEntry
      ? isReclaimableOwnEntry(existingEntryNode.toJSON())
      : entryCarriesOwnChain(existingEntryNode.toJSON()));
  if (pruneOnly) {
    if (entryExists && isCollection(existingEntryNode)) {
      const current = existingEntryNode.toJSON();
      for (const key of droppedManagedKeys(current, entry)) {
        const next = managedEntryValue(key, current, entry);
        if (next === undefined) doc.deleteIn([...path, key]);
        else doc.setIn([...path, key], doc.createNode(next));
      }
    }
  } else if (mergeInPlace) {
    const current = existingEntryNode.toJSON();
    for (const key of managedEntryKeys(entry)) {
      const next = managedEntryValue(key, current, entry);
      if (next === undefined) doc.deleteIn([...path, key]);
      else doc.setIn([...path, key], doc.createNode(next));
    }
  } else {
    doc.setIn(path, doc.createNode(entry));
  }

  let text = doc.toString();
  const crlfDominant = isCrlfDominant(body);
  const wantTrailingNewline = body.endsWith('\n');
  if (wantTrailingNewline) {
    if (!text.endsWith('\n')) text = `${text}\n`;
  } else {
    text = text.replace(/\n+$/, '');
  }
  if (crlfDominant) {
    text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  }
  const newText = `${hasBom ? '\uFEFF' : ''}${text}`;

  if (newText !== raw) {
    atomicWriteFileSync(configPath, newText, { mode: existingFileMode(configPath) });
  }
  if (pruneOnly && newText === raw) return { kind: 'unchanged' };
  return { kind: entryExists ? 'overwritten' : 'written' };
}

export interface EditorMcpResult {
  editorId: EditorId;
  label: string;
  action: 'written' | 'overwritten' | 'skipped-missing' | 'skipped-flag' | 'failed' | 'declined';
  configPath: string;
  serverName: string;
  error?: string;
  declineReason?: McpWriteDeclineReason;
  configScope?: 'project';
}

export const LAUNCH_CONFIG_NAME = 'open-knowledge-ui';

export function isEditorTargetAvailable(
  target: EditorMcpTarget,
  cwd: string,
  home?: string,
): boolean {
  try {
    const probePath = target.detectPath?.(cwd, home) ?? dirname(target.configPath(cwd, home));
    return existsSync(probePath);
  } catch {
    return false;
  }
}

export function writeWouldFabricateDetection(
  target: EditorMcpTarget,
  cwd: string,
  home?: string,
): boolean {
  try {
    const configDir = resolve(dirname(target.configPath(cwd, home)));
    const probePath = resolve(target.detectPath?.(cwd, home) ?? configDir);
    return probePath === configDir || configDir.startsWith(probePath + sep);
  } catch {
    return false;
  }
}

export function writeEditorMcpConfig(
  target: EditorMcpTarget,
  cwd: string,
  installOptions: McpInstallOptions,
  home?: string,
  configPathOverride?: string,
): EditorMcpResult {
  const serverName = target.serverName(cwd);
  let configPath: string;
  try {
    configPath = configPathOverride ?? target.configPath(cwd, home);
  } catch (err) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath: '',
      serverName,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const pruneOnly = installOptions.pruneOnly === true;
  const oss = serverName === DESKTOP_PRODUCTS.oss.mcpServerName;
  if (
    (oss && configPathOverride !== undefined) ||
    (pruneOnly && (target.format === 'file' || !existsSync(configPath)))
  ) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'skipped-flag',
      configPath,
      serverName,
      ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
    };
  }

  const enforceAvailability =
    !installOptions.skipAvailabilityCheck ||
    target.offerOnlyWhenDetected === true ||
    writeWouldFabricateDetection(target, cwd, home);
  if (!configPathOverride && enforceAvailability && !isEditorTargetAvailable(target, cwd, home)) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'skipped-missing',
      configPath,
      serverName,
    };
  }

  if (configPathOverride !== undefined) {
    try {
      assertBrainPathSafe(configPath, cwd);
    } catch (err) {
      return {
        editorId: target.id,
        label: target.label,
        action: 'failed',
        configPath,
        serverName,
        error: err instanceof Error ? err.message : String(err),
        configScope: 'project' as const,
      };
    }
  }

  if (target.format === 'file') {
    return writeManagedEditorFile(target, configPath, serverName, installOptions, {
      isProjectScope: configPathOverride !== undefined,
    });
  }

  let targetEntry: Record<string, unknown>;
  try {
    targetEntry = target.buildEntry(cwd, installOptions);
  } catch (err) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath,
      serverName,
      error: err instanceof Error ? err.message : String(err),
      ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
    };
  }

  try {
    if (!pruneOnly) mkdirSync(dirname(configPath), { recursive: true });
  } catch (err) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath,
      serverName,
      error: err instanceof Error ? err.message : String(err),
      ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
    };
  }

  const captured: {
    action: 'written' | 'overwritten' | 'unchanged' | 'declined';
    declineReason?: McpWriteDeclineReason;
  } = { action: 'written' };
  let lockErr: Error | undefined;
  try {
    withFileLockSync(
      `${configPath}.lock`,
      () => {
        const writePath = resolveHarnessWritePaths(configPath).writePath;
        if (!pruneOnly) mkdirSync(dirname(writePath), { recursive: true });
        if (oss) {
          const current = classifyExistingMcpEntry(target, cwd, home, writePath, serverName);
          if (current.kind === 'decline') {
            captured.action = 'declined';
            captured.declineReason = current.reason;
            return;
          }
          if (
            current.kind === 'foreign' ||
            (current.kind === 'present' && !isReclaimableOwnEntry(current.entry))
          )
            throw new Error(
              'The openknowledge-oss entry has been changed or belongs to another installation. Move it aside before reconnecting OpenKnowledge-OSS.',
            );
        }
        const moved = moveRetiredKeysAtPath(writePath, target, serverName);
        if (moved.kind === 'declined') {
          captured.action = 'declined';
          captured.declineReason = moved.reason;
          return;
        }
        if (target.format === 'toml') {
          const tomlOutcome = upsertTomlMcpConfig(
            getTomlConfigEngine(),
            writePath,
            target.topLevelKey,
            serverName,
            targetEntry,
            installOptions.replaceEntry === true,
            installOptions.pruneOnly === true,
          );
          captured.action = tomlOutcome.kind;
          if (tomlOutcome.kind === 'declined') captured.declineReason = tomlOutcome.reason;
          return;
        }
        if (target.format === 'yaml') {
          const yamlOutcome = upsertYamlMcpConfig(
            writePath,
            target.topLevelKey,
            serverName,
            targetEntry,
            installOptions.replaceEntry === true,
            installOptions.pruneOnly === true,
          );
          captured.action = yamlOutcome.kind;
          if (yamlOutcome.kind === 'declined') captured.declineReason = yamlOutcome.reason;
          return;
        }
        const outcome = upsertJsonMcpConfig(
          writePath,
          target.topLevelKey,
          serverName,
          targetEntry,
          target.serverMapSubKey,
          installOptions.replaceEntry === true,
          installOptions.pruneOnly === true,
        );
        captured.action = outcome.kind;
        if (outcome.kind === 'declined') captured.declineReason = outcome.reason;
      },
      {
        onWarn: (message, context) =>
          process.stderr.write(`[openknowledge] ${message} ${JSON.stringify(context)}\n`),
      },
    );
  } catch (err) {
    lockErr = err instanceof Error ? err : new Error(String(err));
  }
  if (lockErr) {
    return {
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath,
      serverName,
      error: lockErr.message,
      ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
    };
  }

  if (captured.action === 'declined') {
    return {
      editorId: target.id,
      label: target.label,
      action: 'declined',
      configPath,
      serverName,
      declineReason: captured.declineReason,
      ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
    };
  }

  return {
    editorId: target.id,
    label: target.label,
    action: captured.action === 'unchanged' ? 'skipped-flag' : captured.action,
    configPath,
    serverName,
    ...(configPathOverride !== undefined ? { configScope: 'project' as const } : {}),
  };
}

export const MANAGED_FILE_BUILDERS: Partial<
  Record<EditorId, (options?: McpInstallOptions) => string>
> = {
  pi: buildPiExtensionSource,
};

function writeManagedEditorFile(
  target: EditorMcpTarget,
  configPath: string,
  serverName: string,
  installOptions: McpInstallOptions,
  opts: { isProjectScope: boolean },
): EditorMcpResult {
  const scopeField = opts.isProjectScope ? { configScope: 'project' as const } : {};
  const fail = (err: unknown): EditorMcpResult => ({
    editorId: target.id,
    label: target.label,
    action: 'failed',
    configPath,
    serverName,
    error: err instanceof Error ? err.message : String(err),
    ...scopeField,
  });

  const buildFileContent = MANAGED_FILE_BUILDERS[target.id];
  if (!buildFileContent) {
    return fail(
      new Error(
        `No managed-file builder registered for editor "${target.id}" (format: 'file' targets need a MANAGED_FILE_BUILDERS entry).`,
      ),
    );
  }
  let desired: string;
  try {
    desired = buildFileContent(installOptions);
  } catch (err) {
    return fail(err);
  }

  try {
    mkdirSync(dirname(configPath), { recursive: true });
  } catch (err) {
    return fail(err);
  }

  const captured: { action: 'written' | 'overwritten' } = { action: 'written' };
  try {
    withFileLockSync(
      `${configPath}.lock`,
      () => {
        moveRetiredPiExtensionFiles(configPath);
        let existing: string | null = null;
        try {
          existing = readFileSync(configPath, 'utf-8');
        } catch {
          existing = null;
        }
        if (existing === desired) {
          captured.action = 'overwritten';
          return;
        }
        atomicWriteFileSync(
          configPath,
          desired,
          existing !== null ? { mode: existingFileMode(configPath) } : undefined,
        );
        captured.action = existing === null ? 'written' : 'overwritten';
      },
      {
        onWarn: (message, context) =>
          process.stderr.write(`[openknowledge] ${message} ${JSON.stringify(context)}\n`),
      },
    );
  } catch (err) {
    return fail(err);
  }

  return {
    editorId: target.id,
    label: target.label,
    action: captured.action,
    configPath,
    serverName,
    ...scopeField,
  };
}

const DEV_CHANNEL_USER_MCP_REFUSAL = `A dev build registers no OpenKnowledge MCP entry in user-level editor config. To use this checkout, point your AI tool at \`${CHECKOUT_CLI_COMMAND} mcp\` with ${OK_CHANNEL_ENV}=dev in its environment, or set ${OK_CHANNEL_ENV}=stable`;

export interface UserMcpConfigsOptions {
  editors: EditorId[];
  home?: string;
  replaceEntry?: boolean;
  pruneOnly?: boolean;
}

export async function writeUserMcpConfigs(opts: UserMcpConfigsOptions): Promise<EditorMcpResult[]> {
  const targets = resolveEditorTargets(opts.editors)
    .map((target) => userMcpTarget(target.id))
    .filter((t) => t.scope === 'global');
  if (isDevChannel()) {
    return targets.map((target) => ({
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath: target.configPath('', opts.home),
      serverName: target.serverName(''),
      error: DEV_CHANNEL_USER_MCP_REFUSAL,
    }));
  }
  const installOptions: McpInstallOptions = {
    mode: 'published',
    skipAvailabilityCheck: true,
    ...(opts.replaceEntry === true ? { replaceEntry: true } : {}),
    ...(opts.pruneOnly === true ? { pruneOnly: true } : {}),
  };
  return targets.map((target) => writeEditorMcpConfig(target, '', installOptions, opts.home));
}

export function readExistingMcpEntry(
  target: EditorMcpTarget,
  cwd: string,
  home?: string,
  configPathOverride?: string,
): Record<string, unknown> | null {
  const classified = classifyExistingMcpEntry(target, cwd, home, configPathOverride);
  return classified.kind === 'present' ? classified.entry : null;
}

export type McpDeclineReason = McpConfigDeclineReason | McpLauncherDeclineReason;

type McpWriteDeclineReason = Exclude<McpConfigDeclineReason, 'missing-symlink-target'>;

export function detectInstalledEditors(cwd: string, home?: string): EditorId[] {
  const detected: EditorId[] = [];
  for (const id of ALL_EDITOR_IDS) {
    if (id === 'claude-desktop') continue;
    if (isEditorTargetAvailable(EDITOR_TARGETS[id], cwd, home)) {
      detected.push(id);
    }
  }
  return detected;
}
