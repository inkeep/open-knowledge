import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test } from 'vitest';
import { getLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import { withLocalAcquisitionRegistry } from './acquisition-contract.test-helper.ts';
import { AcpRegistry } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

const adapter = '@agentclientprotocol/claude-agent-acp';
const sdk = '@anthropic-ai/claude-agent-sdk';
const runtime = '@anthropic-ai/claude-agent-sdk-win32-x64';
const pin = '0.110.0';
const sdkPin = '0.3.330';
const published = '2020-01-01T00:00:00.000Z';
const missingRuntime =
  'Claude native binary not found for win32-x64. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set CLAUDE_CODE_EXECUTABLE.';

const adapterBin = `
const sdk = require(${JSON.stringify(sdk)});
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  let response = { result: {} };
  if (method === 'initialize') response.result = { protocolVersion: 1, agentCapabilities: {} };
  if (method === 'session/new') {
    try {
      require('node:fs').writeFileSync(process.env.FIXTURE_RUNTIME_PATH, sdk.start());
      response.result = { sessionId: 'fixture-session' };
    } catch (err) {
      const details = err.code === 'MODULE_NOT_FOUND' ? ${JSON.stringify(missingRuntime)} : err.message;
      response = { error: { code: -32603, message: 'Internal error', data: { details } } };
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\\n');
});
`;

test('Retry opens the same Claude conversation after npm allows the missing Windows runtime', async (ctx) => {
  ctx.skip(
    process.platform !== 'win32' || process.arch !== 'x64',
    'requires Windows x64 npm dispatch',
  );
  const log = getLogger('claude-runtime-retry');
  await withLocalAcquisitionRegistry(
    async (home) => {
      const localDir = join(home, 'Team Project');
      mkdirSync(localDir);
      const config = join(home, '.npmrc');
      writeFileSync(config, 'omit=optional\n');
      const runtimeLog = join(home, 'started-runtime');
      const agent = {
        id: 'claude-acp',
        name: 'Claude',
        version: pin,
        distribution: {
          npx: { package: `${adapter}@${pin}`, env: { FIXTURE_RUNTIME_PATH: runtimeLog } },
        },
      };
      const manager = new AcpThreadManager({
        contentDir: localDir,
        localDir,
        globalDir: null,
        attachmentSources: 'embedded',
        hostFileAccess: false,
        projectSkillSourceDir: null,
        isExcludedPath: () => false,
        isIgnoredPath: () => false,
        registry: new AcpRegistry({
          localDir,
          log,
          fetchImpl: async () => Response.json({ agents: [agent] }),
        }),
        log,
      });
      try {
        await manager.init();
        const { threadId } = await manager.createThread({
          agent: { source: 'registry', id: agent.id },
        });
        const events: ThreadEvent[] = [];
        await manager.subscribe(threadId, 0, (frame) => {
          if (frame.op === 'event') events.push(frame.event);
          if (frame.op === 'events') events.push(...frame.events);
        });
        await waitWithinTestBudget(
          'the first Claude launch to settle',
          () =>
            events.some(
              (event) =>
                event.kind === 'status' &&
                ['error', 'ready', 'auth_required', 'crashed', 'exited'].includes(event.status),
            ),
          { timeoutMs: 120_000 },
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            kind: 'status',
            status: 'error',
            failure: expect.objectContaining({
              reason: 'session-setup',
              machineDetail: expect.stringContaining(missingRuntime),
            }),
          }),
        );
        writeFileSync(config, '');
        await expect(manager.retryThread(threadId)).resolves.toMatchObject({
          threadId,
          status: 'ready',
          agent: { id: agent.id, version: pin },
        });
        const startedRuntime = realpathSync.native(readFileSync(runtimeLog, 'utf8'));
        const cache = realpathSync.native(join(home, 'npm-cache'));
        expect(startedRuntime.startsWith(cache + sep)).toBe(true);
      } finally {
        await manager.destroy();
      }
    },
    {
      extraPackages: [
        {
          name: adapter,
          version: pin,
          published,
          bin: adapterBin,
          dependencies: { [sdk]: sdkPin },
        },
        {
          name: sdk,
          version: sdkPin,
          published,
          optionalDependencies: { [runtime]: sdkPin },
          files: {
            'index.js': `exports.start = () => {
  const cli = require.resolve('${runtime}/claude.exe');
  require('node:child_process').execFileSync(cli, ['--version'], { stdio: 'ignore' });
  return cli;
};`,
          },
        },
        {
          name: runtime,
          version: sdkPin,
          published,
          files: {
            'claude.exe': readFileSync(process.execPath),
          },
        },
      ],
    },
  );
}, 120_000);
