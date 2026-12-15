import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CLOUD_FIRST_RUN_VERSION,
  MCP_STATUS_FILE_NAME,
} from '../../../src/shared/mcp-status-marker.ts';
import { smokeUserHomeDir } from './app-product.ts';
import type { DesktopTarget } from './desktop-target.ts';

export function mcpStatusMarkerPath(
  tmpHome: string,
  target?: DesktopTarget,
  env?: NodeJS.ProcessEnv,
): string {
  return join(smokeUserHomeDir(tmpHome, target, env), MCP_STATUS_FILE_NAME);
}

export function seedMcpConsentComplete(
  tmpHome: string,
  target?: DesktopTarget,
  env?: NodeJS.ProcessEnv,
): void {
  const markerPath = mcpStatusMarkerPath(tmpHome, target, env);
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    JSON.stringify({
      configured: true,
      configuredAt: new Date().toISOString(),
      editors: [],
      firstRunVersion: CLOUD_FIRST_RUN_VERSION,
    }),
  );
}

export function seedMcpConsentSkipped(
  tmpHome: string,
  target?: DesktopTarget,
  env?: NodeJS.ProcessEnv,
): void {
  const markerPath = mcpStatusMarkerPath(tmpHome, target, env);
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    JSON.stringify({
      configured: false,
      skippedAt: new Date().toISOString(),
      firstRunVersion: CLOUD_FIRST_RUN_VERSION,
    }),
  );
}
