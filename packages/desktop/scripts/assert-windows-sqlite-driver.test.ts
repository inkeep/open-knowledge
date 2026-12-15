import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { sqliteDriverProblems } from './assert-windows-sqlite-driver.mjs';

const X64 = 0x8664;
const ARM64 = 0xaa64;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pe(machine: number): Buffer {
  const image = Buffer.alloc(0x90);
  image.writeUInt16LE(0x5a4d, 0);
  image.writeUInt32LE(0x80, 0x3c);
  image.writeUInt32LE(0x4550, 0x80);
  image.writeUInt16LE(machine, 0x84);
  return image;
}

function dist(drivers: Record<string, Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-win-cloud-driver-'));
  roots.push(root);
  for (const [packageDir, bytes] of Object.entries(drivers)) {
    const release = join(
      root,
      packageDir,
      'resources/cli/node_modules/better-sqlite3/build/Release',
    );
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, 'better_sqlite3.node'), bytes);
  }
  return root;
}

test('each Windows package passes when it carries the driver built for its own arch', () => {
  expect(
    sqliteDriverProblems(dist({ 'win-unpacked': pe(X64), 'win-arm64-unpacked': pe(ARM64) })),
  ).toEqual([]);
});

test('an arm64 package carrying the x64 driver is named, with the machine it needs', () => {
  const root = dist({ 'win-unpacked': pe(X64), 'win-arm64-unpacked': pe(X64) });
  expect(sqliteDriverProblems(root)).toEqual([
    `${join(root, 'win-arm64-unpacked/resources/cli/node_modules/better-sqlite3/build/Release/better_sqlite3.node')} targets machine 0x8664, but the win-arm64-unpacked package needs 0xaa64.`,
  ]);
});

test('a driver that is not a Windows image is refused', () => {
  const [problem] = sqliteDriverProblems(
    dist({
      'win-unpacked': Buffer.from('\x7fELF not a PE image'),
      'win-arm64-unpacked': pe(ARM64),
    }),
  );
  expect(problem).toMatch(
    /win-unpacked[\\/].*better_sqlite3\.node is not a PE image, but the win-unpacked package needs 0x8664\.$/,
  );
});

test('a package with no driver fails rather than passing', () => {
  expect(() => sqliteDriverProblems(dist({ 'win-unpacked': pe(X64) }))).toThrow(/ENOENT/);
});
