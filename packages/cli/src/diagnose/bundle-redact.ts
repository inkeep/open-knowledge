import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import { escapeRegExp } from '@inkeep/openknowledge-core/util/escape-regexp';
import { parseDocument, visit } from 'yaml';
import { redactContent } from '../commands/bug-report-redact.ts';

const CONTENT_DIR_TOKEN = '<CONTENT_DIR>';

const HOME_FOLDER_SPELLING = /^(?:[A-Za-z]:)?~$/;

export interface RedactStagedBundleOpts {
  stagingDir: string;
  contentDir: string;
}

interface RedactCtx {
  contentDirPattern: RegExp | null;
}

function contentDirSpellings(contentDir: string): readonly string[] {
  const resolved = [contentDir];
  try {
    resolved.push(realpathSync.native(contentDir));
  } catch {}
  const absolute = resolved.flatMap((spelling) => [spelling, spelling.replaceAll('\\', '/')]);
  const scrubbed = absolute
    .map((spelling) => redactContent(spelling).redacted)
    .filter((spelling) => !HOME_FOLDER_SPELLING.test(spelling));
  return [...new Set([...absolute, ...scrubbed])].filter((spelling) => spelling.length > 0);
}

export function contentDirPattern(contentDir: string): RegExp | null {
  const spellings = contentDirSpellings(contentDir);
  if (spellings.length === 0) return null;
  const alternatives = [...spellings]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  return new RegExp(`(?:${alternatives})(?![\\p{L}\\p{N}_.+~-]+[\\\\/])`, 'gu');
}

export function mentionsContentDir(text: string, pattern: RegExp | null): boolean {
  if (pattern === null) return false;
  pattern.lastIndex = 0;
  return pattern.test(text);
}

function replaceContentDir(value: string, pattern: RegExp | null): string {
  return pattern === null ? value : value.replace(pattern, CONTENT_DIR_TOKEN);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function redactValue(node: unknown, ctx: RedactCtx): unknown {
  if (typeof node === 'string') {
    return replaceContentDir(node, ctx.contentDirPattern);
  }
  if (Array.isArray(node)) {
    return node.map((item) => redactValue(item, ctx));
  }
  if (!isObject(node)) {
    return node;
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    result[k] = redactValue(v, ctx);
  }
  return result;
}

function redactJsonlFile(filePath: string, ctx: RedactCtx): void {
  const content = readFileSync(filePath, 'utf-8');
  if (content.length === 0) return;
  const hasTrailingNewline = content.endsWith('\n');
  const lines = content.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (i === lines.length - 1 && line === '') continue;
    if (line.length === 0) {
      out.push('');
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      const redacted = redactValue(parsed, ctx);
      out.push(JSON.stringify(redacted));
    } catch {
      out.push(line);
    }
  }
  const newContent = hasTrailingNewline ? `${out.join('\n')}\n` : out.join('\n');
  writeFileSync(filePath, newContent);
}

function redactJsonFile(filePath: string, ctx: RedactCtx): void {
  const content = readFileSync(filePath, 'utf-8');
  if (content.trim().length === 0) return;
  try {
    const parsed = JSON.parse(content);
    const redacted = redactValue(parsed, ctx);
    const trailingNewline = content.endsWith('\n') ? '\n' : '';
    writeFileSync(filePath, `${JSON.stringify(redacted, null, 2)}${trailingNewline}`);
  } catch {
    const replaced = replaceContentDir(content, ctx.contentDirPattern);
    if (replaced !== content) writeFileSync(filePath, replaced);
  }
}

function redactPlainFile(filePath: string, ctx: RedactCtx): void {
  const content = readFileSync(filePath, 'utf-8');
  const replaced = replaceContentDir(content, ctx.contentDirPattern);
  if (replaced !== content) writeFileSync(filePath, replaced);
}

function redactYamlFile(filePath: string, ctx: RedactCtx): void {
  const doc = parseDocument(readFileSync(filePath, 'utf-8'));
  if (doc.errors.length > 0) {
    redactPlainFile(filePath, ctx);
    return;
  }
  let masked = false;
  visit(doc, {
    Scalar(_key, node) {
      if (typeof node.value !== 'string') return;
      const value = replaceContentDir(node.value, ctx.contentDirPattern);
      if (value === node.value) return;
      node.value = value;
      masked = true;
    },
  });
  if (masked) writeFileSync(filePath, doc.toString());
}

function walkDirFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name));
  } catch (err) {
    if (errnoCodeOrUnknown(err) === 'ENOENT') return [];
    throw err;
  }
}

const STATE_JSON_FILES = new Set(['agent-presence.json', 'agent-effects.json', 'runtime.json']);

export function isRotatedLogPath(filePath: string): boolean {
  return /\.log\.\d+$/.test(filePath);
}

function isLineDelimitedJson(filePath: string): boolean {
  return filePath.endsWith('.jsonl') || filePath.endsWith('.log') || isRotatedLogPath(filePath);
}

export const CONTENT_SUBDIRS_MASKED = [
  'telemetry',
  'logs',
  'process',
  'diagnostic-reports',
] as const;

export function redactStagedBundle(opts: RedactStagedBundleOpts): void {
  const ctx: RedactCtx = { contentDirPattern: contentDirPattern(opts.contentDir) };

  for (const subdir of CONTENT_SUBDIRS_MASKED) {
    for (const filePath of walkDirFiles(join(opts.stagingDir, subdir))) {
      if (isLineDelimitedJson(filePath)) {
        redactJsonlFile(filePath, ctx);
      } else if (filePath.endsWith('.json')) {
        redactJsonFile(filePath, ctx);
      } else {
        redactPlainFile(filePath, ctx);
      }
    }
  }

  for (const filePath of walkDirFiles(join(opts.stagingDir, 'state'))) {
    const base = basename(filePath);
    if (filePath.endsWith('.jsonl')) {
      redactJsonlFile(filePath, ctx);
    } else if (STATE_JSON_FILES.has(base)) {
      redactJsonFile(filePath, ctx);
    } else if (filePath.endsWith('.yaml')) {
      redactYamlFile(filePath, ctx);
    } else {
      redactPlainFile(filePath, ctx);
    }
  }
}
