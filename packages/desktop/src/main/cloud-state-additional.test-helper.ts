import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';

const brainId = '00000000-0000-4000-8000-000000000001';
const brainUrl = `https://cloud.example/projects/${brainId}`;
const timestamp = '2026-11-11T00:00:00.000Z';

function folderOf(home: string) {
  const folder = join(home, 'project');
  mkdirSync(folder, { mode: 0o700 });
  return folder;
}

async function agentBrain(home: string) {
  const { agentBrainFor } = await import('./agents/agent-brain.ts');
  return agentBrainFor({
    home,
    cliPath: join(home, 'open-knowledge-cloud'),
    cliCommand: process.execPath,
    cliCommandName: 'open-knowledge-cloud',
    name: 'Cloud project',
    project: { kind: 'cloud', workspaceId: 'wsp_01jd8x9k2m3n4p5q6r7s8t9v0w', projectId: brainId },
    syncedFolder: null,
  });
}

export async function runAdditionalCreator(name: string, home: string, root: string) {
  switch (name) {
    case 'named SQLite database boot': {
      const { startNodeBrain: startNodeProject } = await import(
        '../../../node-sqlite-host/src/boot.ts'
      );
      const metadata = await import('../../../node-sqlite-host/src/named-brain-metadata.ts');
      const directory = metadata.brainDirectory('cloud-boot', {});
      const databasePath = join(directory, metadata.BRAIN_DATABASE_FILE);
      const running = await startNodeProject({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath,
        brainId,
        localPrincipal: {
          id: 'test-author',
          displayName: 'Local Author',
          displayEmail: 'author@example.test',
          display_name: 'Local Author',
          display_email: 'author@example.test',
          source: 'synthesized',
          createdAt: timestamp,
        },
      });
      try {
        assert.equal(existsSync(databasePath), true);
      } finally {
        await running.close();
      }
      break;
    }
    case 'server crash local artifact': {
      const { writeCrashArtifacts } = await import('../../../server/src/crash-capture.ts');
      writeCrashArtifacts(
        folderOf(home),
        {
          timestamp,
          origin: 'uncaughtException',
          error: { name: 'Error', message: 'test error', stack: null },
          pid: process.pid,
          uptimeSec: 0,
        },
        home,
      );
      break;
    }
    case 'npx installed-package record': {
      const producer = await import('../../../server/src/acp/launch.ts');
      const fixture = await import('../../../server/src/acp/package-acquisition.test-helper.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const bin = join(home, 'bin');
      mkdirSync(bin);
      fixture.installNodeFixture(bin);
      const witness = join(home, 'npx-invoked');
      fixture.writeExecutable(
        join(bin, 'npx'),
        `require('node:fs').writeFileSync(${JSON.stringify(witness)}, 'installed');`,
      );
      const descriptor = 'cloud-creator-fixture@1.0.0';
      const result = await producer.resolveRegistryLaunch(
        fixture.registryPackage(descriptor, 'npx', { PATH: bin }),
        null,
        log,
        undefined,
        (launch) => Promise.resolve(launch),
        { install: true },
      );
      assert.equal(existsSync(witness), true);
      assert.equal(existsSync(join(root, 'acp-agents', 'npx-installed.json')), true);
      assert.deepEqual((result as NonNullable<typeof result>).args.slice(0, 3), [
        '--yes=false',
        '--loglevel=error',
        descriptor,
      ]);
      break;
    }
    case 'cached npx installed-package record': {
      const producer = await import('../../../server/src/acp/launch.ts');
      const fixture = await import('../../../server/src/acp/package-acquisition.test-helper.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const bin = join(home, 'bin');
      mkdirSync(bin);
      fixture.installNodeFixture(bin);
      const installs = join(home, 'npx-installs.log');
      const probes = join(home, 'npm-probes.log');
      fixture.writeExecutable(
        join(bin, 'npx'),
        `require('node:fs').appendFileSync(${JSON.stringify(installs)}, 'installed');`,
      );
      fixture.writeRecordingNpm(bin, probes);
      const agent = fixture.registryPackage('cloud-cache-fixture@1.0.0', 'npx', { PATH: bin });
      const launch = () =>
        producer.resolveRegistryLaunch(agent, null, log, undefined, async (value) => value, {
          install: true,
        });
      await launch();
      const first = lstatSync(root);
      assert.equal(first.isDirectory(), true);
      assert.equal(first.uid, (process.getuid as NonNullable<typeof process.getuid>)());
      assert.equal(first.mode & 0o777, 0o700);
      const firstInstalls = readFileSync(installs, 'utf8');
      const firstProbes = readFileSync(probes, 'utf8');
      assert.notEqual(firstInstalls, '');
      assert.notEqual(firstProbes, '');
      rmSync(root, { recursive: true });
      assert.equal(existsSync(root), false);
      const result = await launch();
      assert.equal((result as NonNullable<typeof result>).kind, 'npx');
      assert.equal(existsSync(join(root, 'acp-agents', 'npx-installed.json')), true);
      assert.equal(readFileSync(installs, 'utf8'), firstInstalls);
      assert.equal(readFileSync(probes, 'utf8'), firstProbes);
      break;
    }
    case 'project skill staging wrapper': {
      const { stageBrainSkill: stageProjectSkill } = await import(
        '../../../server/src/acp/brain-skill-staging.ts'
      );
      const { getLocalDir } = await import('../../../server/src/config/paths.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const { DESKTOP_PRODUCTS } = await import('../../../core/src/constants/product.ts');
      const log = createTestLogger('cloud-state-creator');
      const sourceDir = join(home, 'bundle');
      mkdirSync(sourceDir);
      writeFileSync(
        join(sourceDir, 'SKILL.md'),
        '---\nname: open-knowledge\ndescription: test\n---\nTest content.\n',
      );
      const staged = await stageProjectSkill({
        localDir: getLocalDir(folderOf(home)),
        sourceDir,
        product: DESKTOP_PRODUCTS.cloud,
        log,
      });
      assert.equal(existsSync(join(staged, 'SKILL.md')), true);
      break;
    }
    case 'agent project startup': {
      const { createAgentBrains } = await import('../utility/agent-host/brains.ts');
      const { openKnowledgeUserHomeDir } = await import(
        '../../../core/src/constants/openknowledge-user-home.ts'
      );
      const brains = createAgentBrains(openKnowledgeUserHomeDir(home));
      try {
        const brain = await agentBrain(home);
        brains.register(brain);
        const manager = await brains.manager(brain.key);
        assert.ok(manager);
      } finally {
        await brains.close();
      }
      break;
    }
    case 'agent project CLI bin': {
      const { ensureAgentCliBinDir } = await import(
        '../../../desktop/src/shared/agent-cli-bin-dir.ts'
      );
      const { openKnowledgeUserHomeDir, openKnowledgeAgentsDir } = await import(
        '../../../core/src/server.ts'
      );
      const bin = await ensureAgentCliBinDir(
        openKnowledgeAgentsDir(openKnowledgeUserHomeDir(home)),
        process.execPath,
        'open-knowledge-cloud',
      );
      assert.equal(existsSync(join(bin, 'open-knowledge-cloud')), true);
      break;
    }
    case 'agent project workbench': {
      const { prepareThreadWorkbench } = await import('../utility/agent-host/brains.ts');
      const fixture = await import('../../../server/src/acp/package-acquisition.test-helper.ts');
      const { createTestLogger } = await import('../../../server/src/logger.ts');
      const log = createTestLogger('cloud-state-creator');
      const brain = await agentBrain(home);
      fixture.writeExecutable(brain.mcp.command, 'process.exitCode = 1;');
      const result = await prepareThreadWorkbench(brain, 'test-thread', '.agents/skills', log);
      assert.equal(result.snapshot, null);
      assert.equal(existsSync(result.scratch), true);
      break;
    }
    case 'agent project skill mirror': {
      const { reconcileBrainSkillMirror } = await import(
        '../../../desktop/src/utility/agent-host/skill-mirror.ts'
      );
      const brain = await agentBrain(home);
      await reconcileBrainSkillMirror(brain, '.agents/skills', []);
      assert.equal(existsSync(brain.workDir), true);
      break;
    }
    case 'agent session skill snapshot': {
      const { materializeBrainSkillSession } = await import(
        '../../../desktop/src/utility/agent-host/skill-mirror.ts'
      );
      const brain = await agentBrain(home);
      const scratch = await materializeBrainSkillSession(
        brain,
        join(brain.stateDir, 'test-thread'),
        '.agents/skills',
        [],
      );
      assert.equal(existsSync(scratch), true);
      break;
    }
    case 'daemon trash recovery':
    case 'daemon trash text preservation': {
      const { bindingStateDir } = await import('../../../daemon/src/state-dir.ts');
      const { Trash, syncTrashDir } = await import('../../../daemon/src/trash.ts');
      const folder = folderOf(home);
      const trash = new Trash({
        boundFolder: folder,
        trashDir: syncTrashDir(bindingStateDir(brainUrl, folder)),
      });
      let saved: Awaited<ReturnType<typeof trash.recover>>;
      if (name === 'daemon trash recovery') {
        const path = join(folder, 'cloud.md');
        writeFileSync(path, 'preserved content');
        saved = await trash.recover('cloud.md', path);
      } else saved = await trash.preserveText('cloud.md', 'kept', 'preserved content');
      assert.equal(readFileSync(saved, 'utf8'), 'preserved content');
      break;
    }
    default:
      throw new Error(`Unknown Cloud state creator: ${name}`);
  }
}
