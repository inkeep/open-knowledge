import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { privateParent } from '../../cloud-token-endpoint.ts';
import type { BackgroundHostPaths } from '../paths.ts';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function ensurePrivateRunDir(paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>): void {
  if (process.platform === 'win32') {
    mkdirSync(paths.runDir, { recursive: true });
    return;
  }
  privateParent(paths.home, `${paths.runDir}/.`, true);
}

export function readGatewayToken(tokenPath: string): string | null {
  try {
    const token = readFileSync(tokenPath, 'utf8').trim();
    return TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function ensureGatewayToken(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir' | 'tokenPath'>,
): string {
  ensurePrivateRunDir(paths);
  const existing = readGatewayToken(paths.tokenPath);
  if (existing !== null) return existing;
  const token = newToken();
  const staged = `${paths.tokenPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(staged, token, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(staged, paths.tokenPath);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const winner = readGatewayToken(paths.tokenPath);
    if (winner !== null) return winner;
    return rotateGatewayToken(paths);
  } finally {
    rmSync(staged, { force: true });
  }
}

export function rotateGatewayToken(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir' | 'tokenPath'>,
): string {
  ensurePrivateRunDir(paths);
  const token = newToken();
  const staged = `${paths.tokenPath}.${process.pid}.tmp`;
  writeFileSync(staged, token, { mode: 0o600, flag: 'wx' });
  renameSync(staged, paths.tokenPath);
  return token;
}
