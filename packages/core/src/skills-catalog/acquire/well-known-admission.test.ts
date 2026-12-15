import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  discoverWellKnownSkills,
  fetchWellKnownSkill,
  readWellKnownIndex,
  type WellKnownIndex,
} from './well-known.ts';

let server: Server;
let origin: string;
let connections: number;

const index: WellKnownIndex = {
  basePath: '/.well-known/agent-skills',
  skills: [{ name: 'writer', description: '', files: ['SKILL.md'] }],
};

beforeEach(async () => {
  connections = 0;
  server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener address');
  origin = `https://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('default read, discovery and cached-index imports refuse loopback before connecting', async () => {
  await expect(readWellKnownIndex(origin)).rejects.toThrow(/public addresses/);
  await expect(discoverWellKnownSkills(origin)).rejects.toThrow(/public addresses/);
  await expect(
    fetchWellKnownSkill({ kind: 'well-known', origin, skill: 'writer' }, { index }),
  ).rejects.toThrow(/public addresses/);
  expect(connections).toBe(0);
});

test('a hostname resolving to loopback is refused before connecting', async () => {
  const hostname = origin.replace('127.0.0.1', 'localhost');
  await expect(readWellKnownIndex(hostname)).rejects.toThrow(
    /must resolve only to public addresses: localhost/,
  );
  await expect(
    fetchWellKnownSkill({ kind: 'well-known', origin: hostname, skill: 'writer' }, { index }),
  ).rejects.toThrow(/must resolve only to public addresses: localhost/);
  expect(connections).toBe(0);
});
