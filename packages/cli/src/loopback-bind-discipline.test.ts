import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';
import { LOOPBACK_SCAN_ROOT } from './loopback-bind-discipline.reads.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = join(__dirname, '..');
const SCAN_ROOT = join(__dirname, '..', '..', '..', LOOPBACK_SCAN_ROOT);

const SELF_BASENAME = basename(fileURLToPath(import.meta.url));

interface FileLines {
  path: string;
  lines: string[];
}

function listScannedTestFiles(relativePath: typeof relative = relative): FileLines[] {
  const out: FileLines[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (
        !entry.isFile() ||
        !(isTestOnlySourceFile(entry.name, 'vitest') && entry.name.endsWith('.ts'))
      )
        continue;
      if (entry.name === SELF_BASENAME) continue;
      out.push({
        path: relativePath(PACKAGE_ROOT, abs).replaceAll('\\', '/'),
        lines: readFileSync(abs, 'utf-8').split('\n'),
      });
    }
  }
  walk(SCAN_ROOT);
  return out;
}

function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

const LOOPBACK_HOST_LITERAL = /['"](?:127\.0\.0\.1|::1)['"]/;
const IPC_PATH_OPTIONS = /^\.listen\(\s*\{\s*path(?:\s*:\s*[^{}()[\],]+)?\s*\}\s*[,)]/;

export function findNonLoopbackListenCalls(lines: string[]): Array<{ line: number; text: string }> {
  const violations: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (isCommentOnlyLine(line)) continue;
    const idx = line.indexOf('.listen(');
    if (idx === -1) continue;
    let window = line.slice(idx);
    for (let j = i + 1; j <= i + 3 && !window.includes(')') && j < lines.length; j++) {
      window += `\n${lines[j] ?? ''}`;
    }
    const paren = window.indexOf(')');
    if (paren !== -1) window = window.slice(0, paren + 1);
    if (!LOOPBACK_HOST_LITERAL.test(window) && !IPC_PATH_OPTIONS.test(window)) {
      violations.push({ line: i + 1, text: line.trim() });
    }
  }
  return violations;
}

const AMBIGUOUS_LOCALHOST_DIAL = /\b(?:https?|wss?):\/\/localhost:\$\{/;

export function findAmbiguousLocalhostDials(
  lines: string[],
): Array<{ line: number; text: string }> {
  const violations: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (isCommentOnlyLine(line)) continue;
    if (AMBIGUOUS_LOCALHOST_DIAL.test(line)) {
      violations.push({ line: i + 1, text: line.trim() });
    }
  }
  return violations;
}

describe('loopback bind discipline (cli test sources)', () => {
  const files = listScannedTestFiles();

  test('there are test files to scan (sanity)', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => f.path.endsWith('commands/start.test.ts'))).toBe(true);
  });

  test('win32 path semantics still yield the /-separated sanity key', () => {
    const win32Files = listScannedTestFiles(win32.relative);
    expect(win32Files.some((f) => f.path.endsWith('commands/start.test.ts'))).toBe(true);
  });

  test('every TCP listen call binds an explicit loopback host literal', () => {
    const violations: string[] = [];
    for (const file of files) {
      for (const v of findNonLoopbackListenCalls(file.lines)) {
        violations.push(`  ${file.path}:${v.line}    ${v.text}`);
      }
    }
    expect(
      violations,
      `Hostless rig bind found — a bare listen(0) binds the IPv6 wildcard '::', whose loopback-specific ` +
        `port slots stay silently bindable by foreign processes; their listeners then intercept this rig's ` +
        `localhost dials (the rotating integration-suite flake). Bind a loopback-specific host ` +
        `(e.g. listen(0, '127.0.0.1', cb)) and dial the literal from server.address():\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  test('no interpolated-port localhost dial URLs', () => {
    const violations: string[] = [];
    for (const file of files) {
      for (const v of findAmbiguousLocalhostDials(file.lines)) {
        violations.push(`  ${file.path}:${v.line}    ${v.text}`);
      }
    }
    expect(
      violations,
      `Ambiguous-name rig dial found — 'localhost' resolves '::1'-first, exactly the loopback-specific slot ` +
        `a foreign process can hold while the rig sits on a wildcard (or single-family) bind. Dial the ` +
        `literal address the rig actually bound (a rig-advertised base URL, or ` +
        `http://127.0.0.1:\${port}):\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  test('listen predicate fires on planted violations and not on adjacent negatives', () => {
    expect(findNonLoopbackListenCalls(['  s.listen(0, () => {']).length).toBe(1);
    expect(
      findNonLoopbackListenCalls(['    httpServer.listen(port, () => resolve());']).length,
    ).toBe(1);

    expect(findNonLoopbackListenCalls(["  server.listen(0, 'localhost', cb);"]).length).toBe(1);

    expect(findNonLoopbackListenCalls(["  server.listen(0, '127.0.0.1', resolve);"]).length).toBe(
      0,
    );
    expect(findNonLoopbackListenCalls(["  s.listen(port, '::1', cb);"]).length).toBe(0);

    expect(
      findNonLoopbackListenCalls(['  server.listen(', '    0,', "    '127.0.0.1',", '    cb)'])
        .length,
    ).toBe(0);

    expect(findNonLoopbackListenCalls(['  // before httpServer.listen() resolves']).length).toBe(0);
    expect(
      findNonLoopbackListenCalls([' * boot scan runs BEFORE httpServer.listen().']).length,
    ).toBe(0);

    expect(findNonLoopbackListenCalls(['  s.listen(port, host, cb);']).length).toBe(1);

    expect(findNonLoopbackListenCalls(["  s.listen(0, '0.0.0.0', cb);"]).length).toBe(1);
    expect(findNonLoopbackListenCalls(['  socket.listen({ path }, resolve);'])).toEqual([]);
    expect(findNonLoopbackListenCalls(['  socket.listen({ path: socketPath }, resolve);'])).toEqual(
      [],
    );
    expect(findNonLoopbackListenCalls(['  s.listen({ port: 0 }, resolve);']).length).toBe(1);
    expect(findNonLoopbackListenCalls(['  s.listen({ path, port: 0 }, resolve);']).length).toBe(1);
    expect(findNonLoopbackListenCalls(['  s.listen({ ...options, path }, resolve);']).length).toBe(
      1,
    );
  });

  test('dial predicate fires on planted violations and not on adjacent negatives', () => {
    expect(
      findAmbiguousLocalhostDials([
        `  const res = await fetch(\`http://localhost:\${handle.port}/v1/brains/local/bootstrap\`);`,
      ]).length,
    ).toBe(1);
    expect(
      findAmbiguousLocalhostDials([`    url: \`ws://localhost:\${port}/collab\`,`]).length,
    ).toBe(1);

    expect(
      findAmbiguousLocalhostDials([`  const res = await fetch(\`http://127.0.0.1:\${port}/x\`);`])
        .length,
    ).toBe(0);

    expect(findAmbiguousLocalhostDials(["  origin: 'http://localhost:5173',"]).length).toBe(0);

    expect(findAmbiguousLocalhostDials([`  // dials http://localhost:\${port} today`]).length).toBe(
      0,
    );

    expect(findAmbiguousLocalhostDials(["  host: 'localhost:5173',"]).length).toBe(0);
  });
});
