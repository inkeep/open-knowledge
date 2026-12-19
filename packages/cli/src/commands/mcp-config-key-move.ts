import { existsSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { findNodeAtLocation, getNodeValue } from 'jsonc-parser';
import { isMap, isScalar, parseDocument } from 'yaml';
import { isOwnPiExtensionSource } from '../integrations/pi-extension.ts';
import { getTomlConfigEngine } from '../native/toml-config-engine.ts';
import { configFileDeclineReason } from '../utils/config-file-error.ts';
import { isObject } from '../utils/is-object.ts';
import { type EditorMcpTarget, entryLaunchesOk } from './editors.ts';
import { existingFileMode, isCrlfDominant, surgicalJsonDelete } from './jsonc-surgical.ts';
import {
  hasDuplicateContainer,
  JSON_CONFIG_MAX_BYTES,
  type McpConfigDeclineReason,
  parseJsoncObjectTree,
  readServerContainer,
  serverKeyRepeats,
  serverMapPath,
} from './mcp-entry-classification.ts';

interface RetiredKeyChange {
  readonly kind: 'moved' | 'dropped';
  readonly from: string;
}

type MoveDeclineReason = Exclude<McpConfigDeclineReason, 'missing-symlink-target'>;

export function retiredMcpServerNames(): readonly string[] {
  return currentDesktopProduct().retiredMcpServerNames;
}

function planRetiredKeyChanges(servers: unknown, current: string): RetiredKeyChange[] {
  if (!isObject(servers)) return [];
  const changes: RetiredKeyChange[] = [];
  let currentIsOurs = entryLaunchesOk(servers[current]);
  let currentHeld = servers[current] !== undefined;
  for (const name of retiredMcpServerNames()) {
    if (name === current || !entryLaunchesOk(servers[name])) continue;
    if (!currentHeld) {
      changes.push({ kind: 'moved', from: name });
      currentHeld = true;
      currentIsOurs = true;
    } else if (currentIsOurs) {
      changes.push({ kind: 'dropped', from: name });
    }
  }
  return changes;
}

type EntryFormatTarget = Extract<EditorMcpTarget, { format: 'json' | 'toml' | 'yaml' }>;

type TextMove =
  | { readonly kind: 'edited'; readonly text: string }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'declined'; readonly reason: MoveDeclineReason };

function splitBom(raw: string): { bom: string; body: string } {
  return raw.charCodeAt(0) === 0xfeff ? { bom: '﻿', body: raw.slice(1) } : { bom: '', body: raw };
}

function keepLineEndings(source: string, edited: string): string {
  const { body } = splitBom(source);
  let text = edited;
  if (body.trim() === '' || body.endsWith('\n')) {
    if (!text.endsWith('\n')) text = `${text}\n`;
  } else {
    text = text.replace(/\n+$/, '');
  }
  if (isCrlfDominant(body)) text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  return text;
}

function moveJsonKeys(raw: string, target: EntryFormatTarget, current: string): TextMove {
  const tree = parseJsoncObjectTree(raw);
  if (!tree) return { kind: 'declined', reason: 'unparseable' };
  if (
    hasDuplicateContainer(tree, target.topLevelKey, target.serverMapSubKey) ||
    [current, ...retiredMcpServerNames()].some((name) =>
      serverKeyRepeats(tree, target.topLevelKey, target.serverMapSubKey, name),
    )
  ) {
    return { kind: 'declined', reason: 'duplicate-container' };
  }
  const root = getNodeValue(tree) as Record<string, unknown>;
  const servers = readServerContainer(root, target.topLevelKey, target.serverMapSubKey);
  const changes = planRetiredKeyChanges(servers, current);
  if (changes.length === 0) return { kind: 'unchanged' };

  let text = raw;
  for (const change of changes) {
    const entryPath = serverMapPath(target.topLevelKey, target.serverMapSubKey, change.from);
    if (change.kind === 'dropped') {
      text = surgicalJsonDelete(text, entryPath).text;
      continue;
    }
    const currentTree = parseJsoncObjectTree(text);
    const keyNode = currentTree
      ? findNodeAtLocation(currentTree, entryPath)?.parent?.children?.[0]
      : undefined;
    if (keyNode === undefined) return { kind: 'declined', reason: 'unparseable' };
    text = `${text.slice(0, keyNode.offset)}${JSON.stringify(current)}${text.slice(keyNode.offset + keyNode.length)}`;
  }
  return { kind: 'edited', text };
}

function moveYamlKeys(raw: string, target: EntryFormatTarget, current: string): TextMove {
  const { bom, body } = splitBom(raw);
  const doc = parseDocument(body);
  if (doc.errors.length > 0) return { kind: 'declined', reason: 'unparseable' };
  const servers = doc.getIn([target.topLevelKey], true);
  if (!isMap(servers)) return { kind: 'unchanged' };
  const changes = planRetiredKeyChanges(
    (doc.toJS() as Record<string, unknown> | null)?.[target.topLevelKey],
    current,
  );
  if (changes.length === 0) return { kind: 'unchanged' };

  for (const change of changes) {
    if (change.kind === 'dropped') {
      doc.deleteIn([target.topLevelKey, change.from]);
      continue;
    }
    const pair = servers.items.find((item) => isScalar(item.key) && item.key.value === change.from);
    if (pair === undefined || !isScalar(pair.key))
      return { kind: 'declined', reason: 'unparseable' };
    pair.key.value = current;
  }
  return { kind: 'edited', text: `${bom}${keepLineEndings(raw, doc.toString())}` };
}

function moveTomlKeys(raw: string, target: EntryFormatTarget, current: string): TextMove {
  const engine = getTomlConfigEngine();
  const { bom, body } = splitBom(raw);
  let servers: unknown;
  try {
    servers = engine.parseToObject(body)[target.topLevelKey];
  } catch {
    return { kind: 'declined', reason: 'unparseable' };
  }
  const changes = planRetiredKeyChanges(servers, current);
  if (changes.length === 0) return { kind: 'unchanged' };
  if (engine.backend === 'fallback') return { kind: 'declined', reason: 'no-native-writer' };

  let text = body;
  try {
    for (const change of changes) {
      text =
        change.kind === 'dropped'
          ? engine.removeEntry(text, change.from).text
          : engine.renameEntry(text, change.from, current).text;
    }
  } catch {
    return { kind: 'declined', reason: 'unparseable' };
  }
  return { kind: 'edited', text: `${bom}${keepLineEndings(raw, text)}` };
}

function moveRetiredKeysInText(raw: string, target: EntryFormatTarget, current: string): TextMove {
  if (raw.trim() === '') return { kind: 'unchanged' };
  if (Buffer.byteLength(raw, 'utf-8') > JSON_CONFIG_MAX_BYTES) {
    return { kind: 'declined', reason: 'oversize' };
  }
  if (target.format === 'toml') return moveTomlKeys(raw, target, current);
  if (target.format === 'yaml') return moveYamlKeys(raw, target, current);
  return moveJsonKeys(raw, target, current);
}

export function moveRetiredKeysAtPath(
  path: string,
  target: EntryFormatTarget,
  current: string,
): TextMove {
  if (!existsSync(path)) return { kind: 'unchanged' };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (error) {
    return { kind: 'declined', reason: configFileDeclineReason(error) };
  }
  const moved = moveRetiredKeysInText(raw, target, current);
  if (moved.kind === 'edited' && moved.text !== raw) {
    atomicWriteFileSync(path, moved.text, { mode: existingFileMode(path) });
  }
  return moved;
}

function isOwnPiExtensionFile(path: string): boolean {
  try {
    return lstatSync(path).isFile() && isOwnPiExtensionSource(readFileSync(path, 'utf-8'));
  } catch {
    return false;
  }
}

function pathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function hasPiExtensionFiles(managedPath: string): boolean {
  return (
    pathPresent(managedPath) ||
    retiredMcpServerNames().some((name) => {
      const retiredPath = join(dirname(managedPath), `${name}.ts`);
      return retiredPath !== managedPath && isOwnPiExtensionFile(retiredPath);
    })
  );
}

export function removeRetiredPiExtensionFiles(managedPath: string): void {
  for (const name of retiredMcpServerNames()) {
    const retiredPath = join(dirname(managedPath), `${name}.ts`);
    if (retiredPath !== managedPath && isOwnPiExtensionFile(retiredPath)) {
      rmSync(retiredPath, { force: true });
    }
  }
}

export function moveRetiredPiExtensionFiles(managedPath: string): void {
  for (const name of retiredMcpServerNames()) {
    const retiredPath = join(dirname(managedPath), `${name}.ts`);
    if (retiredPath === managedPath || !isOwnPiExtensionFile(retiredPath)) continue;
    if (pathPresent(managedPath)) {
      if (isOwnPiExtensionFile(managedPath)) rmSync(retiredPath, { force: true });
    } else {
      renameSync(retiredPath, managedPath);
    }
  }
}
