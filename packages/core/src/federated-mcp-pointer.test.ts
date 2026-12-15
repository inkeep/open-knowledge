import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { cloudFederatedMcpPointerPath } from './cloud-state-paths.ts';
import { readFederatedMcpPointer, writeFederatedMcpPointer } from './federated-mcp-pointer.ts';

test('the Cloud pointer producer and consumer use the isolated root and leave legacy state untouched', () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-ptr-'));
  const pointer = {
    resource: 'https://example.test/mcp',
    issuer: 'https://example.test',
    keyringService: 'openknowledge-cloud-host',
  };
  try {
    mkdirSync(join(home, '.ok'));
    writeFileSync(join(home, '.ok/federated-mcp.json'), 'legacy sentinel');
    writeFederatedMcpPointer(home, pointer);
    expect(readFederatedMcpPointer(home)).toEqual(pointer);
    expect(existsSync(cloudFederatedMcpPointerPath(home))).toBe(true);
    writeFederatedMcpPointer(home, null);
    expect(readFederatedMcpPointer(home)).toBeUndefined();
    expect(readFileSync(join(home, '.ok/federated-mcp.json'), 'utf8')).toBe('legacy sentinel');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a pointer an earlier version wrote, naming a hyphenated sign-in service, reads as signed out', () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-ptr-'));
  try {
    writeFederatedMcpPointer(home, {
      resource: 'https://example.test/mcp',
      issuer: 'https://example.test',
      keyringService: 'open-knowledge-cloud-host',
    });
    expect(existsSync(cloudFederatedMcpPointerPath(home))).toBe(true);
    expect(readFederatedMcpPointer(home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
