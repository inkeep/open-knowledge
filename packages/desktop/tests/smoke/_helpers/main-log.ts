import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core';
import {
  BRAIN_LOGS_FOLDER,
  backgroundHostPaths,
  isBrainLogsKey,
} from '@inkeep/openknowledge-core/server';
import type { TestInfo } from '@playwright/test';
import { smokeDesktopProduct } from './app-product';
import { bootLogDirFor } from './launch-readiness';

export const MAIN_LOG_ATTACHMENT_BYTES = 128 * 1024;

export const SERVER_LOG_ATTACHMENT_BYTES = 64 * 1024;

const TEXT_LIMIT = 160;
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>)]+/gi;
const EMAIL = /[^\s@'"`<>()]+@[^\s@'"`<>()]+\.[a-z]{2,}/gi;
const HOME_PATH = /~[\\/][^\s'"`<>]*/g;
const FILE_PATH = /(?:\b[A-Za-z]:)?(?:[\\/][^\s'"`<>\\/]+){2,}[\\/]?/g;
const LONG_RUN = /[A-Za-z0-9+/=_-]{24,}/g;
const LOGGER_NAME = /^[a-z][a-z0-9:_.-]{0,39}$/;

export function redactedText(text: string, limit: number = TEXT_LIMIT): string {
  const redacted = text
    .replace(ADDRESS, '<address>')
    .replace(EMAIL, '<email>')
    .replace(HOME_PATH, '<path>')
    .replace(FILE_PATH, '<path>')
    .replace(LONG_RUN, '<long>')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit)}…`;
}

const MAIN_LOG_PREFIX = 'desktop.';
const MESSAGE_KEPT_SUBSYSTEM = 'cloud';
const WORD_FIELDS: ReadonlySet<string> = new Set([
  'action',
  'answer',
  'eventSource',
  'kind',
  'mode',
  'outcome',
  'phase',
  'platform',
  'source',
  'stage',
  'status',
  'subsystem',
  'trigger',
  'windowKind',
]);
const WORD_VALUE = /^[a-z][a-z-]{0,31}$/;
const EVENT_VALUE = /^[a-z][a-zA-Z0-9.-]{0,79}$/;
const TIME_VALUE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const VERSION_VALUE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,40})?$/;
const FIELD_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;

function parsedObject(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return Object.fromEntries(Object.entries(parsed));
}

function shapedFields(parsed: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      if (FIELD_KEY.test(key)) kept[key] = value;
    } else if (typeof value === 'string') {
      const shaped =
        (key === 'time' && TIME_VALUE.test(value)) ||
        (key === 'version' && VERSION_VALUE.test(value)) ||
        (key === 'event' && EVENT_VALUE.test(value)) ||
        (WORD_FIELDS.has(key) && WORD_VALUE.test(value));
      if (shaped) kept[key] = value;
    }
  }
  return kept;
}

export function mainLogEventLine(line: string): string | null {
  const parsed = parsedObject(line);
  if (parsed === null) return null;
  const kept = shapedFields(parsed);
  if (kept.subsystem === MESSAGE_KEPT_SUBSYSTEM) {
    if (typeof parsed.msg === 'string' && parsed.msg.trim() !== '')
      kept.msg = redactedText(parsed.msg);
    return JSON.stringify(kept);
  }
  return 'event' in kept ? JSON.stringify(kept) : null;
}

export function serverLogEventLine(line: string): string | null {
  const parsed = parsedObject(line);
  if (parsed === null) return null;
  const kept = shapedFields(parsed);
  if (typeof parsed.name === 'string' && LOGGER_NAME.test(parsed.name)) kept.name = parsed.name;
  if (typeof parsed.msg === 'string' && parsed.msg.trim() !== '')
    kept.msg = redactedText(parsed.msg);
  return 'event' in kept || 'msg' in kept ? JSON.stringify(kept) : null;
}

function keptTail(
  lines: readonly string[],
  limitBytes: number,
): { totalBytes: number; keptBytes: number; body: string } {
  const whole = Buffer.from(lines.map((line) => `${line}\n`).join(''));
  if (whole.length <= limitBytes) {
    return { totalBytes: whole.length, keptBytes: whole.length, body: whole.toString('utf8') };
  }
  const cut = whole.subarray(whole.length - limitBytes);
  const lineStart = cut.indexOf(0x0a);
  const kept = lineStart === -1 ? cut : cut.subarray(lineStart + 1);
  return { totalBytes: whole.length, keptBytes: kept.length, body: kept.toString('utf8') };
}

function scopeOf(events: { readonly totalBytes: number; readonly keptBytes: number }): string {
  return events.keptBytes === events.totalBytes
    ? `all ${events.totalBytes} bytes`
    : `the last ${events.keptBytes} of ${events.totalBytes} bytes`;
}

export interface MainLogEvents {
  readonly dir: string;
  readonly totalBytes: number;
  readonly keptBytes: number;
  readonly body: string;
}

export function mainLogEvents(
  home: string,
  limitBytes: number = MAIN_LOG_ATTACHMENT_BYTES,
): MainLogEvents | null {
  const dir = bootLogDirFor(home);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.startsWith(MAIN_LOG_PREFIX) && name.endsWith('.log'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (names.length === 0) return null;
  const lines = names.flatMap((name) =>
    readFileSync(join(dir, name), 'utf8')
      .split('\n')
      .map(mainLogEventLine)
      .filter((line): line is string => line !== null),
  );
  return { dir, ...keptTail(lines, limitBytes) };
}

export interface ServerLogEvents {
  readonly brainLogs: string;
  readonly totalBytes: number;
  readonly keptBytes: number;
  readonly body: string;
}

const SERVER_LOG_FILES = [
  BRAIN_DIAGNOSTIC_FILES.logsPrevious,
  BRAIN_DIAGNOSTIC_FILES.logsCurrent,
] as const;

function readableDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function serverLogEvents(
  home: string,
  limitBytes: number = SERVER_LOG_ATTACHMENT_BYTES,
): ServerLogEvents[] {
  const brainsDir = join(bootLogDirFor(home), BRAIN_LOGS_FOLDER);
  const found: ServerLogEvents[] = [];
  for (const key of readableDirNames(brainsDir).filter(isBrainLogsKey).sort()) {
    const files = readableDirNames(join(brainsDir, key));
    const lines = SERVER_LOG_FILES.filter((file) => files.includes(file)).flatMap((file) =>
      readFileSync(join(brainsDir, key, file), 'utf8')
        .split('\n')
        .map(serverLogEventLine)
        .filter((line): line is string => line !== null),
    );
    if (lines.length === 0) continue;
    found.push({ brainLogs: key.slice(0, 12), ...keptTail(lines, limitBytes) });
  }
  return found;
}

export async function attachServerLogEvents(
  testInfo: Pick<TestInfo, 'attach'>,
  homes: readonly string[],
): Promise<void> {
  for (const [slot, home] of homes.entries()) {
    try {
      for (const [index, events] of serverLogEvents(home).entries()) {
        await testInfo.attach(`server-log-events-${slot}-${index}`, {
          body: `${scopeOf(events)} of the event lines of the server logs kept under the key beginning ${events.brainLogs}\n${events.body}`,
          contentType: 'text/plain',
        });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[smoke-test] could not attach server-log-events-${slot}: ${reason}`);
    }
  }
}

export interface BackgroundHostLogEvents {
  readonly totalBytes: number;
  readonly keptBytes: number;
  readonly body: string;
}

export function simulateOfflineSwitchesIn(text: string): boolean[] {
  return text.split('\n').flatMap((line) => {
    const fields = parsedObject(line);
    if (fields === null || fields.event !== 'local-endpoint.simulated-offline') return [];
    return typeof fields.enabled === 'boolean' ? [fields.enabled] : [];
  });
}

export function backgroundHostLogEvents(
  home: string,
  limitBytes: number = SERVER_LOG_ATTACHMENT_BYTES,
): BackgroundHostLogEvents | null {
  let text: string;
  try {
    text = readFileSync(backgroundHostPaths(smokeDesktopProduct(), home).logPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const lines = text
    .split('\n')
    .map(serverLogEventLine)
    .filter((line): line is string => line !== null);
  return lines.length === 0 ? null : keptTail(lines, limitBytes);
}

export async function attachBackgroundHostLogEvents(
  testInfo: Pick<TestInfo, 'attach'>,
  homes: readonly string[],
): Promise<void> {
  for (const [slot, home] of homes.entries()) {
    try {
      const events = backgroundHostLogEvents(home);
      if (events === null) continue;
      await testInfo.attach(`background-host-log-events-${slot}`, {
        body: `${scopeOf(events)} of the event lines of the background process's log\n${events.body}`,
        contentType: 'text/plain',
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[smoke-test] could not attach background-host-log-events-${slot}: ${reason}`);
    }
  }
}

export async function attachMainLogEvents(
  testInfo: Pick<TestInfo, 'attach'>,
  homes: readonly string[],
): Promise<void> {
  for (const [slot, home] of homes.entries()) {
    try {
      const events = mainLogEvents(home);
      if (events === null) continue;
      await testInfo.attach(`main-log-events-${slot}`, {
        body: `${scopeOf(events)} of the event lines of the main logs under ${events.dir}\n${events.body}`,
        contentType: 'text/plain',
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[smoke-test] could not attach main-log-events-${slot}: ${reason}`);
    }
  }
}
