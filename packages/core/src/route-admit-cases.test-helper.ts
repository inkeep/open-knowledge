import type { FileRoute } from './route-admit.ts';

export type RouteAdmitVerdict = FileRoute | 'out-of-scope';

export interface RouteAdmitCase {
  readonly relPath: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly verdict: RouteAdmitVerdict;
  readonly rendersByName?: boolean;
  readonly decidedByFolderIgnoreFiles?: true;
  readonly createPageKeepsName?: true;
  readonly importRefusesName?: true;
}

const LINE = 512 * 1024;
export const ROUTE_ADMIT_SKILL = '.agents/skills/example';
export const ROUTE_ADMIT_SKILL_PAGE =
  '---\nname: example\ndescription: An example skill\n---\n\n# Example\n';

const utf8 = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

function png(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(64);
  bytes.set([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  return bytes;
}

const ZIP = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00);
const SKILL = ROUTE_ADMIT_SKILL;

export const ROUTE_ADMIT_CASES: readonly RouteAdmitCase[] = [
  {
    relPath: 'README.md',
    bytes: utf8('# Readme\n'),
    verdict: 'page',
    rendersByName: false,
    createPageKeepsName: true,
  },
  { relPath: 'notes/exact.md', bytes: utf8('a'.repeat(LINE)), verdict: 'page' },
  { relPath: 'notes/big.md', bytes: utf8('a'.repeat(LINE + 1)), verdict: 'file' },
  { relPath: 'notes/latin1.md', bytes: Uint8Array.of(0x63, 0x61, 0x66, 0xe9), verdict: 'file' },
  {
    relPath: 'data.json',
    bytes: utf8('{"enabled":true}\n'),
    verdict: 'page',
    rendersByName: true,
    createPageKeepsName: true,
  },
  {
    relPath: 'src/app.ts',
    bytes: utf8('export const a = 1;\r\n'),
    verdict: 'page',
    rendersByName: false,
    createPageKeepsName: true,
  },
  {
    relPath: 'config.yaml',
    bytes: utf8('server:\n  port: 8080\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  {
    relPath: 'Makefile',
    bytes: utf8('all:\n\techo hi\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  { relPath: 'LICENSE', bytes: utf8('MIT License\n'), verdict: 'page', createPageKeepsName: true },
  {
    relPath: 'Dockerfile',
    bytes: utf8('FROM node:24\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  {
    relPath: 'diagrams/board.excalidraw',
    bytes: utf8('{"type":"excalidraw","version":2,"elements":[]}\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  {
    relPath: 'diagrams/flow.mmd',
    bytes: utf8('graph TD\n  A --> B\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  {
    relPath: 'diagrams/arch.svg',
    bytes: utf8('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>\n'),
    verdict: 'file',
    rendersByName: true,
    importRefusesName: true,
  },
  { relPath: 'fixtures/big.json', bytes: utf8(`"${'a'.repeat(600 * 1024)}"\n`), verdict: 'file' },
  { relPath: 'notes/latin1.txt', bytes: Uint8Array.of(0x63, 0x61, 0x66, 0xe9), verdict: 'file' },
  {
    relPath: 'scripts/run.sh',
    bytes: utf8('#!/bin/sh\necho hi\n'),
    verdict: 'page',
    createPageKeepsName: true,
  },
  {
    relPath: 'images/photo.png',
    bytes: png(),
    verdict: 'file',
    rendersByName: true,
    createPageKeepsName: true,
    importRefusesName: true,
  },
  { relPath: 'slides/deck.key', bytes: ZIP, verdict: 'file', importRefusesName: true },
  { relPath: '.gitignore', bytes: utf8('generated/\n'), verdict: 'page' },
  {
    relPath: '.okignore',
    bytes: utf8('private.md\nprivate.png\n'),
    verdict: 'file',
    importRefusesName: true,
  },
  {
    relPath: 'private.md',
    bytes: utf8('# Only the retired ignore file names me\n'),
    verdict: 'page',
  },
  { relPath: 'private.png', bytes: png(), verdict: 'file', importRefusesName: true },
  {
    relPath: 'generated/out.png',
    bytes: png(),
    verdict: 'out-of-scope',
    decidedByFolderIgnoreFiles: true,
    importRefusesName: true,
  },
  {
    relPath: '.env',
    bytes: utf8('TOKEN=abc\n'),
    verdict: 'out-of-scope',
    rendersByName: false,
    importRefusesName: true,
  },
  {
    relPath: '.env.md',
    bytes: utf8('# Tokens\n'),
    verdict: 'out-of-scope',
    createPageKeepsName: true,
  },
  {
    relPath: 'id_rsa.png',
    bytes: png(),
    verdict: 'out-of-scope',
    rendersByName: false,
    createPageKeepsName: true,
    importRefusesName: true,
  },
  {
    relPath: 'keys/server.key',
    bytes: utf8('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n'),
    verdict: 'out-of-scope',
    importRefusesName: true,
  },
  { relPath: `${SKILL}/SKILL.md`, bytes: utf8(ROUTE_ADMIT_SKILL_PAGE), verdict: 'page' },
  { relPath: `${SKILL}/data/blob.md`, bytes: Uint8Array.of(0x23, 0xff, 0x0a), verdict: 'file' },
  { relPath: `${SKILL}/notes.md`, bytes: utf8('a'.repeat(LINE + 1)), verdict: 'page' },
  { relPath: `${SKILL}/scripts/run.sh`, bytes: utf8('#!/bin/sh\n'), verdict: 'page' },
  {
    relPath: `${SKILL}/scripts/helper.py`,
    bytes: utf8('print("hi")\n'),
    verdict: 'page',
  },
  {
    relPath: `${SKILL}/scripts/latin.py`,
    bytes: Uint8Array.of(0x23, 0xe9, 0x0a),
    verdict: 'file',
  },
  { relPath: `${SKILL}/scripts/large.py`, bytes: utf8('a'.repeat(LINE + 1)), verdict: 'file' },
];

export const CLOUD_DOOR_CASES: readonly RouteAdmitCase[] = ROUTE_ADMIT_CASES.filter(
  ({ decidedByFolderIgnoreFiles }) => decidedByFolderIgnoreFiles !== true,
);

export const CREATE_PAGE_CASES: readonly RouteAdmitCase[] = ROUTE_ADMIT_CASES.filter(
  ({ createPageKeepsName }) => createPageKeepsName === true,
);

export function expectedRouteVerdicts(
  cases: readonly RouteAdmitCase[],
): Record<string, RouteAdmitVerdict> {
  return Object.fromEntries(cases.map(({ relPath, verdict }) => [relPath, verdict]));
}
