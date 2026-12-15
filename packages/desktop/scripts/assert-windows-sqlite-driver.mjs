import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKAGE_MACHINES = { 'win-unpacked': 0x8664, 'win-arm64-unpacked': 0xaa64 };

const DRIVER = [
  'resources',
  'cli',
  'node_modules',
  'better-sqlite3',
  'build',
  'Release',
  'better_sqlite3.node',
];

function peMachine(bytes) {
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) return null;
  const header = bytes.readUInt32LE(0x3c);
  if (header + 6 > bytes.length || bytes.readUInt32LE(header) !== 0x4550) return null;
  return bytes.readUInt16LE(header + 4);
}

const hex = (machine) => `0x${machine.toString(16)}`;

export function sqliteDriverProblems(distDir) {
  return Object.entries(PACKAGE_MACHINES).flatMap(([packageDir, expected]) => {
    const driver = join(distDir, packageDir, ...DRIVER);
    const machine = peMachine(readFileSync(driver));
    if (machine === expected) return [];
    const found = machine === null ? 'is not a PE image' : `targets machine ${hex(machine)}`;
    return [`${driver} ${found}, but the ${packageDir} package needs ${hex(expected)}.`];
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const problems = sqliteDriverProblems(resolve(process.argv[2] ?? 'dist-desktop'));
  for (const problem of problems) console.log(`::error::${problem}`);
  if (problems.length === 0)
    console.log('Each Windows package carries the Cloud CLI SQLite driver built for its own arch.');
  process.exitCode = problems.length === 0 ? 0 : 1;
}
