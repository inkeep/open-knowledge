import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OK_DESKTOP_TERMINAL_ENV,
  OK_HOSTED_AGENT_ENV,
} from '@inkeep/openknowledge-core/constants/mcp';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import { afterAll } from 'vitest';
import { TOOL_HOME_ENV_VARIABLES } from './tool-home-env.test-helper.ts';

for (const name of TOOL_HOME_ENV_VARIABLES) delete process.env[name];
delete process.env[OK_CHANNEL_ENV];
delete process.env[OK_DESKTOP_TERMINAL_ENV];
delete process.env[OK_HOSTED_AGENT_ENV];

if (process.platform === 'linux') {
  const home = mkdtempSync(join(tmpdir(), 'ok-cli-test-file-home-'));
  process.env.HOME = home;
  afterAll(() => rmSync(home, { recursive: true, force: true }));
}
